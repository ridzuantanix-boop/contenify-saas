import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';

const mode=process.argv[2];
if(!['test','send','report'].includes(mode))throw new Error('Use test, send, or report');
const url=process.env.AFFIMATIK_NEON_PRODUCTION_DATABASE_URL;
const apiKey=process.env.RESEND_API_KEY;
if(!url||!apiKey)throw new Error('Neon or Resend credential unavailable');
const destination=new URL(url);
if(destination.protocol!=='postgresql:'||destination.username!=='neondb_owner'||
   !/^ep-dry-moon-bizdf3w4(?:-pooler)?\./.test(destination.hostname)||destination.pathname!=='/neondb')
  throw new Error('Refusing to run outside approved AffiMatik production Neon');
const slug='service_recovery_50_2026_12_03';
const subject='50 kredit percuma sudah masuk ke akaun AffiMatik anda';
const from='AffiMatik <noreply@affimatik.online>';
const replyTo='support@affimatik.online';
const html=readFileSync(resolve('scripts/release/templates/paid-service-recovery-50-email.html'),'utf8');
const plain=readFileSync(resolve('scripts/release/templates/paid-service-recovery-50-email.txt'),'utf8');
const body=plain.replace(/^Subjek:[^\n]*\r?\nPreheader:[^\n]*\r?\n\r?\n/,'');
const hash=s=>createHash('sha256').update(s.trim().toLowerCase()).digest('hex');
const db=new pg.Client({connectionString:url,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:15000});
await db.connect();
try {
  const credits=(await db.query(`SELECT workspace_id FROM public.credit_ledger WHERE metadata->>'campaign'=$1 AND amount=50`,[slug])).rows;
  if(credits.length!==10)throw new Error('Compensation campaign ledger count changed; stop');
  const recipients=(await db.query(`SELECT p.id user_id,o.workspace_id,lower(trim(p.email)) email,
    emp.marketing_enabled
    FROM public.orders o JOIN public.profiles p ON p.id=o.user_id
    LEFT JOIN public.email_marketing_preferences emp ON emp.user_id=p.id
    WHERE o.workspace_id=ANY($1::uuid[])
    GROUP BY p.id,o.workspace_id,p.email,emp.marketing_enabled
    ORDER BY o.workspace_id`,[credits.map(r=>r.workspace_id)])).rows;
  const hashes=recipients.map(r=>hash(r.email));
  const suppressed=new Set((await db.query(`SELECT email_hash FROM public.email_suppressions WHERE active=true AND email_hash=ANY($1::text[])`,[hashes])).rows.map(r=>r.email_hash));
  const eligible=recipients.filter(r=>/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)&&r.marketing_enabled!==false&&!suppressed.has(hash(r.email)));
  if(recipients.length!==10||new Set(hashes).size!==10)throw new Error('Recipient identity mismatch; stop');
  const campaign=(await db.query(`SELECT id,status FROM public.email_campaigns WHERE slug=$1`,[slug])).rows[0];
  if(mode==='report'){
    const stats=campaign?(await db.query(`SELECT status,count(*)::int n FROM public.email_campaign_recipients WHERE campaign_id=$1 GROUP BY status ORDER BY status`,[campaign.id])).rows:[];
    console.log(JSON.stringify({mode,campaignStatus:campaign?.status||'NOT_CREATED',eligible:eligible.length,excluded:recipients.length-eligible.length,stats}));
    process.exit(0);
  }
  async function sendOne(to,key){
    const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({from,to:[to],reply_to:replyTo,subject,html,text:body,tags:[{name:'campaign',value:'service_recovery_50'}]})});
    const result=await response.json().catch(()=>({}));
    if(!response.ok||!result.id)throw new Error(`Resend HTTP ${response.status} ${String(result.name||result.message||'unknown').slice(0,100)}`);
    return result.id;
  }
  const saved=(await db.query(`INSERT INTO public.email_campaigns(slug,name,subject,poster_path,status,target_count,excluded_count,metadata)
    VALUES($1,'AffiMatik 50-credit service recovery',$2,'','DRAFT',$3,$4,$5::jsonb)
    ON CONFLICT(slug) DO UPDATE SET subject=EXCLUDED.subject
    RETURNING id,status`,[slug,subject,eligible.length,recipients.length-eligible.length,JSON.stringify({kind:'essential_service',bonusCampaign:slug,ownerAuthorized:true})])).rows[0];
  if(mode==='test'){
    const admin='admin@affimatik.online',h=hash(admin);
    await db.query(`INSERT INTO public.email_campaign_recipients(campaign_id,email_hash,status)
      VALUES($1,$2,'PENDING') ON CONFLICT(campaign_id,email_hash) DO NOTHING`,[saved.id,h]);
    const prior=(await db.query(`SELECT status FROM public.email_campaign_recipients WHERE campaign_id=$1 AND email_hash=$2`,[saved.id,h])).rows[0];
    if(['ACCEPTED','DELIVERED'].includes(prior.status)){console.log(JSON.stringify({mode,status:'ALREADY_ACCEPTED'}));process.exit(0);}
    const providerId=await sendOne(admin,`${slug}/admin-test-v1`);
    await db.query(`UPDATE public.email_campaign_recipients SET status='ACCEPTED',provider_email_id=$3,attempt_count=attempt_count+1,accepted_at=now(),updated_at=now() WHERE campaign_id=$1 AND email_hash=$2`,[saved.id,h,providerId]);
    await db.query(`UPDATE public.email_campaigns SET status='TESTED',metadata=metadata||$2::jsonb WHERE id=$1`,[saved.id,JSON.stringify({adminTestAcceptedAt:new Date().toISOString()})]);
    console.log(JSON.stringify({mode,status:'PROVIDER_ACCEPTED',providerId,eligible:eligible.length,excluded:recipients.length-eligible.length}));
  } else {
    if(!['TESTED','APPROVED','SENDING','COMPLETED'].includes(saved.status))throw new Error('Admin test has not been accepted');
    await db.query(`UPDATE public.email_campaigns SET status='SENDING',target_count=$2,excluded_count=$3,approved_at=coalesce(approved_at,now()) WHERE id=$1`,[saved.id,eligible.length,recipients.length-eligible.length]);
    let accepted=0,skipped=0;
    for(const recipient of eligible){
      const h=hash(recipient.email);
      await db.query(`INSERT INTO public.email_campaign_recipients(campaign_id,user_id,email_hash,status)
        VALUES($1,$2,$3,'PENDING') ON CONFLICT(campaign_id,email_hash) DO UPDATE
        SET user_id=coalesce(email_campaign_recipients.user_id,excluded.user_id)`,[saved.id,recipient.user_id,h]);
      const prior=(await db.query(`SELECT status FROM public.email_campaign_recipients WHERE campaign_id=$1 AND email_hash=$2`,[saved.id,h])).rows[0];
      if(['ACCEPTED','DELIVERED'].includes(prior.status)){skipped++;continue;}
      const providerId=await sendOne(recipient.email,`${slug}/${h}`);
      await db.query(`UPDATE public.email_campaign_recipients SET status='ACCEPTED',provider_email_id=$3,attempt_count=attempt_count+1,accepted_at=now(),updated_at=now() WHERE campaign_id=$1 AND email_hash=$2`,[saved.id,h,providerId]);
      accepted++;
      await new Promise(resolve=>setTimeout(resolve,700));
    }
    const stats=(await db.query(`SELECT count(*)::int n FROM public.email_campaign_recipients WHERE campaign_id=$1 AND user_id IS NOT NULL AND status IN ('ACCEPTED','DELIVERED')`,[saved.id])).rows[0];
    await db.query(`UPDATE public.email_campaigns SET status='COMPLETED',accepted_count=$2,completed_at=now() WHERE id=$1`,[saved.id,stats.n]);
    console.log(JSON.stringify({mode,status:'PROVIDER_ACCEPTED',eligible:eligible.length,excluded:recipients.length-eligible.length,acceptedThisRun:accepted,alreadyAccepted:skipped,providerAcceptedTotal:stats.n,delivered:'NOT_YET_VERIFIED'}));
  }
} finally {await db.end();}
