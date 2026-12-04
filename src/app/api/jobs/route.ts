import { NextRequest, NextResponse } from 'next/server';
import { publicProviderAvailability } from '@/lib/providers/public-availability';
import { getVideoStyle, getAllVideoStyles } from '@/lib/styles/registry';
import { DynamicPromptCompiler } from '@/lib/engine/compiler';
import { ProductProfile, ScenePlan } from '@/lib/engine/types';
import { ProviderRouter } from '@/lib/providers/router';
import { JobStateMachine } from '@/lib/orchestration/state-machine';
import { getSessionFromRequest, isEmailVerificationPending } from '@/lib/auth/session';
import { DurableStore, PLAN_CONCURRENCY_LIMITS } from '@/lib/db/store';
import { signPrivateAsset } from '@/lib/storage/supabase-assets';
import { neonR2AssetExists, neonR2AssetsEnabled } from '@/lib/storage/neon-r2-assets';
import { persistCompletedVideo, persistLateCompletedVideo } from '@/lib/orchestration/persist-video';
import { getBuiltInScene, sanitizePersonalizationSettings } from '@/lib/personalization/config';
import { findOfficialAvatar, findOfficialBackground, officialAssetDataUri } from '@/lib/personalization/official-assets';
import { customerFailureMessage, describeCustomerFailure } from '@/lib/jobs/customer-failure';
import { deferProvisionalProviderFailure, dispatchDueProviderRetry, isRetryableProviderFailure, scheduleOrFinalizeProviderFailure } from '@/lib/jobs/provider-retry';
import { dispatchNexabotQueueCapacity } from '@/lib/jobs/smart-queue';
import { getWorkspacePaymentControl } from '@/lib/billing/payment-control';


const router = new ProviderRouter();

/**
 * Validates CSRF via Origin / Referer header for state-changing POST requests
 */
function isCsrfSafe(req: NextRequest): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  const origin = req.headers.get('origin');
  const host = req.headers.get('host');
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      return originHost === host;
    } catch {
      return false;
    }
  }
  return true;
}

export async function POST(req: NextRequest) {
  try {
    // 1. CSRF Protection
    if (!isCsrfSafe(req)) {
      return NextResponse.json({ error: 'Permintaan ditolak: Ralat pengesahan Origin CSRF.' }, { status: 403 });
    }

    // 2. Strict Authentication Requirement
    const session = await getSessionFromRequest(req);
    if (!session) {
      return NextResponse.json(
        { error: 'Akses Ditolak: Anda mesti log masuk untuk menghantar tugasan penjanaan video.' },
        { status: 401 }
      );
    }
    if (isEmailVerificationPending(session)) {
      return NextResponse.json({ error: 'Sahkan emel anda sebelum menjana video pertama.', code: 'EMAIL_VERIFICATION_REQUIRED' }, { status: 403 });
    }

    const workspaceId = session.workspaceId;
    const isSuperAdmin = session.role === 'superadmin';
    const paymentControl=await getWorkspacePaymentControl(workspaceId);
    if(paymentControl.paymentHold&&!isSuperAdmin)return NextResponse.json({error:'Pembayaran anda belum dapat disahkan. Penggunaan kredit akaun telah dibekukan sementara. Sila hubungi sokongan untuk menyelesaikan semakan pembayaran.',code:'ACCOUNT_PAYMENT_HOLD'},{status:403});

    // 3. Emergency Generation Pause / Circuit Breaker Check
    const genSettings = await DurableStore.getSystemSettings('generation_status');
    if (genSettings?.paused && !isSuperAdmin) {
      return NextResponse.json(
        { error: genSettings.reason || 'Penjanaan video dijeda sementara bagi tujuan penyelenggaraan teknikal.' },
        { status: 503 }
      );
    }

    const body = await req.json();
    const {
      clientRequestId,
      productName,
      productCategory,
      productFacts = [],
      styleId,
      presetId,
      provider: requestedProvider,
      isMuslimahModest = true,
      creativeInstruction,
      customPrompt,
      imageKeys = [],
      imageAssetId,
      avatarId,
      backgroundId,
      builtInSceneId,
      niche,
      voicePersonality,
      storyboard,
      callToAction,
      audioTreatment,
      customCta,
      productFact,
      creatorPresetId,
      creatorProfileId,
    } = body;

    // Mandate clientRequestId to prevent accidental non-idempotent job creation
    if (!clientRequestId || typeof clientRequestId !== 'string' || clientRequestId.trim().length === 0) {
      return NextResponse.json(
        { error: 'Permintaan tidak sah: clientRequestId (UUID unik) wajib disertakan untuk setiap penjanaan video.' },
        { status: 400 }
      );
    }

    if (!imageAssetId && (!Array.isArray(imageKeys) || imageKeys.length === 0 || typeof imageKeys[0] !== 'string' || imageKeys[0].trim().length === 0)) {
      return NextResponse.json(
        { error: 'Sila muat naik sekurang-kurangnya satu imej rujukan produk sebelum menjana video.' },
        { status: 400 }
      );
    }

    let savedImageUrl: string | undefined;
    if (imageAssetId) {
      if (typeof imageAssetId !== 'string' || !/^[0-9a-f-]{36}$/i.test(imageAssetId) || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        return NextResponse.json({ error: 'Aset imej produk tidak sah.' }, { status: 400 });
      }
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const lookup = await fetch(`${process.env.SUPABASE_URL}/rest/v1/product_images?id=eq.${encodeURIComponent(imageAssetId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}&select=r2_key,mime_type&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      if (!lookup.ok) return NextResponse.json({ error: 'Pengesahan aset imej gagal.' }, { status: 503 });
      const rows = await lookup.json() as Array<{ r2_key: string; mime_type: string }>;
      if (!rows.length) return NextResponse.json({ error: 'Aset imej tidak ditemui dalam ruang kerja ini.' }, { status: 404 });
      if (neonR2AssetsEnabled() && !await neonR2AssetExists(rows[0].r2_key)) {
        return NextResponse.json({ error: 'Imej produk lama belum tersedia selepas pemindahan storan. Muat naik semula gambar asal sebelum jana video; tiada kredit ditolak.', code: 'PRODUCT_IMAGE_REUPLOAD_REQUIRED' }, { status: 409 });
      }
      // Nexabot jobs are dispatched by the durable queue, which resolves the
      // reference once at dispatch time. Avoid reading/encoding large customer
      // images twice during the initial request.
      const queuesThroughNexabot = requestedProvider === 'nexabot' || (!requestedProvider && (styleId || presetId || 'NX01').startsWith('NX'));
      savedImageUrl = queuesThroughNexabot ? undefined : await signPrivateAsset(rows[0].r2_key);
    } else if (process.env.NODE_ENV === 'production' && !Boolean(process.env.VITEST)) {
      return NextResponse.json({ error: 'Simpan imej dalam Pustaka Produk sebelum menjana video.' }, { status: 400 });
    }

    // Disallow mock provider for non-admin accounts in production
    if (requestedProvider === 'mock' && !isSuperAdmin && process.env.NODE_ENV === 'production') {
      return NextResponse.json(
        { error: 'Pembekal Mock dilarang sama sekali dalam persekitaran produksi.' },
        { status: 403 }
      );
    }

    // 4. Video Style Verification
    const targetStyleId = styleId || presetId || 'NX01';
    const style = getVideoStyle(targetStyleId);
    if (!style) {
      return NextResponse.json(
        { error: `Gaya video '${targetStyleId}' tidak sah atau tiada dalam Video Style Registry.` },
        { status: 400 }
      );
    }

    if (style.publicationStatus !== 'published') {
      return NextResponse.json(
        { error: `Gaya video '${targetStyleId}' belum diterbitkan untuk kegunaan umum.` },
        { status: 400 }
      );
    }

    if (requestedProvider && requestedProvider !== style.engine && !(isSuperAdmin && requestedProvider === 'mock')) {
      return NextResponse.json({ error: 'Pembekal tidak sepadan dengan gaya yang dipilih.' }, { status: 400 });
    }

    let verifiedCreatorProfile: { id:string; name:string; version:number; settings:ReturnType<typeof sanitizePersonalizationSettings> } | null = null;
    if (creatorProfileId) {
      if (typeof creatorProfileId !== 'string' || !/^[0-9a-f-]{36}$/i.test(creatorProfileId) || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        return NextResponse.json({ error: 'Creator Profile tidak sah.' }, { status: 400 });
      }
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const response = await fetch(`${process.env.SUPABASE_URL}/rest/v1/creator_profiles?id=eq.${encodeURIComponent(creatorProfileId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}&select=id,name,version,settings&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      if (!response.ok) return NextResponse.json({ error: 'Pengesahan Creator Profile gagal.' }, { status: 503 });
      const rows = await response.json() as Array<{id:string;name:string;version:number;settings:unknown}>;
      if (!rows.length) return NextResponse.json({ error: 'Creator Profile tidak ditemui dalam ruang kerja ini.' }, { status: 404 });
      verifiedCreatorProfile = { ...rows[0], settings: sanitizePersonalizationSettings(rows[0].settings) };
    }
    const hasOwn = (key:string) => Object.prototype.hasOwnProperty.call(body,key);
    const effectiveAvatarId = hasOwn('avatarId') ? avatarId : verifiedCreatorProfile?.settings.avatarId;
    const effectiveBackgroundId = hasOwn('backgroundId') ? backgroundId : verifiedCreatorProfile?.settings.backgroundId;
    const effectiveVoicePersonality = hasOwn('voicePersonality') ? voicePersonality : verifiedCreatorProfile?.settings.voicePersonality;
    const effectiveNiche = hasOwn('niche') ? niche : verifiedCreatorProfile?.settings.niche;
    const effectiveCreativeInstruction = hasOwn('creativeInstruction') ? creativeInstruction : verifiedCreatorProfile?.settings.creativeInstruction;

    const personalization = sanitizePersonalizationSettings({
      styleId: style.id, avatarId:effectiveAvatarId, backgroundId:effectiveBackgroundId, builtInSceneId, niche:effectiveNiche, voicePersonality:effectiveVoicePersonality,
      storyboard, callToAction, audioTreatment, customCta, productFact,
      isMuslimahModest, creativeInstruction:effectiveCreativeInstruction,
    });
    if (effectiveAvatarId && !personalization.avatarId) return NextResponse.json({ error: 'Avatar yang dipilih tidak sah.' }, { status: 400 });
    if (effectiveBackgroundId && !personalization.backgroundId) return NextResponse.json({ error: 'Latar yang dipilih tidak sah.' }, { status: 400 });
    if (builtInSceneId && !getBuiltInScene(personalization.builtInSceneId)) return NextResponse.json({ error: 'Pilihan babak tidak sah.' }, { status: 400 });
    if (personalization.avatarId && (style.category === 'hand_demo' || style.category === 'product_handling' || style.category === 'pov' || style.id.startsWith('RH'))) {
      return NextResponse.json({ error: 'Gaya tangan/produk ini tidak menggunakan avatar presenter. Pilih Auto Presenter atau gaya presenter.' }, { status: 400 });
    }

    let verifiedCreatorPresetId: string | null = null;
    if (creatorPresetId) {
      if (typeof creatorPresetId !== 'string' || !/^[0-9a-f-]{36}$/i.test(creatorPresetId) || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        return NextResponse.json({ error: 'Preset pencipta tidak sah.' }, { status: 400 });
      }
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const response = await fetch(`${process.env.SUPABASE_URL}/rest/v1/creator_presets?id=eq.${encodeURIComponent(creatorPresetId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}&select=id&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      if (!response.ok) return NextResponse.json({ error: 'Pengesahan preset gagal.' }, { status: 503 });
      const rows = await response.json() as Array<{ id: string }>;
      if (!rows.length) return NextResponse.json({ error: 'Preset tidak ditemui dalam ruang kerja ini.' }, { status: 404 });
      verifiedCreatorPresetId = rows[0].id;
    }

    let avatarReference: { id: string; name: string; source: string } | null = null;
    let backgroundReference: { id: string; name: string; source: string } | null = null;
    if (personalization.avatarId) {
      const official = findOfficialAvatar(personalization.avatarId);
      if (official) {
        avatarReference = {
          id: official.id,
          name: official.name,
          source: style.engine === 'nexabot' ? await officialAssetDataUri(req, official.referenceUrl) : new URL(official.referenceUrl, req.url).toString(),
        };
      } else {
        if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return NextResponse.json({ error: 'Pengesahan avatar tidak tersedia.' }, { status: 503 });
        const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const response = await fetch(`${process.env.SUPABASE_URL}/rest/v1/avatars?id=eq.${encodeURIComponent(personalization.avatarId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}&consent_confirmed=eq.true&select=id,name,image_r2_key&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
        if (!response.ok) return NextResponse.json({ error: 'Pengesahan avatar gagal.' }, { status: 503 });
        const rows = await response.json() as Array<{ id: string; name: string; image_r2_key: string }>;
        if (!rows.length) return NextResponse.json({ error: 'Avatar tidak ditemui atau keizinan tidak disahkan.' }, { status: 404 });
        if (neonR2AssetsEnabled() && !await neonR2AssetExists(rows[0].image_r2_key)) {
          return NextResponse.json({ error: 'Imej avatar lama belum tersedia selepas pemindahan storan. Muat naik semula avatar asal sebelum jana video; tiada kredit ditolak.', code: 'AVATAR_IMAGE_REUPLOAD_REQUIRED' }, { status: 409 });
        }
        avatarReference = { id: rows[0].id, name: rows[0].name, source: style.engine === 'nexabot' ? '' : await signPrivateAsset(rows[0].image_r2_key) };
      }
    }
    if (personalization.backgroundId) {
      const official = findOfficialBackground(personalization.backgroundId);
      if (official) {
        backgroundReference = {
          id: official.id,
          name: official.name,
          source: style.engine === 'nexabot' ? await officialAssetDataUri(req, official.referenceUrl) : new URL(official.referenceUrl, req.url).toString(),
        };
      } else {
        if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return NextResponse.json({ error: 'Pengesahan latar tidak tersedia.' }, { status: 503 });
        const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const response = await fetch(`${process.env.SUPABASE_URL}/rest/v1/background_assets?id=eq.${encodeURIComponent(personalization.backgroundId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}&select=id,name,image_r2_key,mime_type&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
        if (!response.ok) return NextResponse.json({ error: 'Pengesahan latar gagal.' }, { status: 503 });
        const rows = await response.json() as Array<{ id: string; name: string; image_r2_key: string; mime_type: string }>;
        if (!rows.length) return NextResponse.json({ error: 'Latar tidak ditemui dalam ruang kerja ini.' }, { status: 404 });
        if (neonR2AssetsEnabled() && !await neonR2AssetExists(rows[0].image_r2_key)) {
          return NextResponse.json({ error: 'Imej latar lama belum tersedia selepas pemindahan storan. Muat naik semula latar asal sebelum jana video; tiada kredit ditolak.', code: 'BACKGROUND_IMAGE_REUPLOAD_REQUIRED' }, { status: 409 });
        }
        backgroundReference = { id: rows[0].id, name: rows[0].name, source: style.engine === 'nexabot' ? '' : await signPrivateAsset(rows[0].image_r2_key) };
      }
    }

    if (process.env.NODE_ENV === 'production' && !isSuperAdmin && !publicProviderAvailability()[style.engine]) {
      return NextResponse.json(
        { error: `${style.engine === 'nexabot' ? 'AffiMatik Voice' : 'AffiMatik Motion'} belum diaktifkan untuk pelanggan. Tiada kredit ditolak.` },
        { status: 503 }
      );
    }

    // 5. Provider Resolution & Explicit Configuration Check
    const durationSeconds = style.durationSeconds;
    const providerName = (requestedProvider || style.engine) as any;

    let providerAdapter;
    try {
      providerAdapter = router.resolveProvider(durationSeconds as any, providerName, isSuperAdmin);
    } catch (configErr: unknown) {
      const msg = configErr instanceof Error ? configErr.message : String(configErr);
      return NextResponse.json({ error: msg }, { status: 503 });
    }

    // 6. Image-first profile and prompt compilation. No Gemini/Vision call,
    // internal product research or generated script is used here. Optional
    // user notes are forwarded as context only; the provider interprets the
    // actual product and creates dialogue/scene details.
    const legacyFacts = Array.isArray(productFacts)
      ? productFacts.filter((fact): fact is string => typeof fact === 'string' && fact.trim().length > 0).map((fact) => fact.trim())
      : [];
    const userFacts = [personalization.productFact, ...legacyFacts].filter(Boolean).slice(0, 10);
    const productProfile: ProductProfile = {
      name: typeof productName === 'string' && productName.trim() ? productName.trim() : 'the uploaded product image',
      category: typeof productCategory === 'string' && productCategory.trim() ? productCategory.trim() : personalization.niche !== 'auto' ? personalization.niche : 'the product shown in the reference image',
      packagingFormat: 'general',
      spokenShortName: 'produk ini',
      confirmedFeatures: userFacts,
      verifiedBenefits: [],
      verifiedFacts: userFacts,
      unknownFields: ['ingredients', 'certifications', 'medical outcomes', 'personal-use results', 'prices', 'testimonials'],
      prohibitedClaims: ['invented ingredients', 'unverified certifications', 'medical outcomes', 'personal-use claims', 'prices', 'testimonials'],
      sourceConfidence: userFacts.length > 0 ? 'verified_user' : 'manual_fallback',
      provenance: 'manual_user_entry',
      isVisionSupported: false,
    };

    const scenePlan: ScenePlan = {
      mainSubject: productProfile.name,
      location: 'an ordinary, bright Malaysian setting chosen by the provider from the reference image',
      lighting: style.actionPlan.lightingSpec,
      cameraDistance: style.cameraProfile,
      cameraMovement: style.actionPlan.cameraMovement,
      startPose: style.actionPlan.startPose,
      actionProgression: style.actionPlan.actionProgression,
      endPose: style.actionPlan.endPose,
      primaryAction: style.actionPlan.primaryAction,
      audioPolicy: style.audioMode,
      targetDurationSeconds: style.durationSeconds,
    };

    let resolvedCreativeInstruction: string | undefined = undefined;
    if (typeof personalization.creativeInstruction === 'string' && personalization.creativeInstruction.trim().length > 0) {
      resolvedCreativeInstruction = personalization.creativeInstruction.trim();
    } else if (style.engine === 'runninghub' && typeof customPrompt === 'string' && customPrompt.trim().length > 0) {
      resolvedCreativeInstruction = customPrompt.trim();
    }

    const compiled = DynamicPromptCompiler.compile(productProfile, style, scenePlan, {
      isMuslimahModest,
      creativeInstruction: resolvedCreativeInstruction,
      callToAction: personalization.callToAction,
      customCta: personalization.customCta,
      avatarName: avatarReference?.name,
      backgroundName: backgroundReference?.name,
      builtInSceneId: personalization.builtInSceneId || undefined,
      niche: personalization.niche,
      voicePersonality: personalization.voicePersonality,
      storyboard: personalization.storyboard,
      audioTreatment: personalization.audioTreatment,
    });

    if (!compiled.preflightValid) {
      return NextResponse.json(
        { error: `Preflight gagal: ${compiled.validationErrors.join(', ')}` },
        { status: 400 }
      );
    }

    // 7. Atomic, Database-Enforced Admission & Credit Reservation (Single Coordinated Transaction)
    const jobId = crypto.randomUUID();
    const requiredCredits = router.calculateCreditCost(durationSeconds as any, providerAdapter.name);
    const maxConcurrent = isSuperAdmin ? 999 : (PLAN_CONCURRENCY_LIMITS[session.tier] || 1);

    const admission = await DurableStore.admitJobAtomic({
      workspaceId,
      userId: session.userId,
      jobId,
      clientRequestId,
      styleId: style.id,
      styleName: style.name,
      presetVersion: 2,
      provider: providerAdapter.name,
      durationSeconds,
      requiredCredits,
      maxConcurrency: maxConcurrent,
      compiledPrompt: compiled.providerPrompt,
      productName: productProfile.name,
      productCategory: productProfile.category,
      inputOptions: {
        isMuslimahModest,
        imageKeysCount: imageKeys.length,
        imageAssetId: typeof imageAssetId === 'string' ? imageAssetId : null,
        avatarId: avatarReference?.id || null,
        avatarName: avatarReference?.name || null,
        avatarAssetSource: avatarReference ? (findOfficialAvatar(avatarReference.id) ? 'official' : 'custom') : null,
        avatarAssetVersion: avatarReference && findOfficialAvatar(avatarReference.id) ? findOfficialAvatar(avatarReference.id)?.version : null,
        backgroundId: backgroundReference?.id || null,
        backgroundName: backgroundReference?.name || null,
        backgroundAssetSource: backgroundReference ? (findOfficialBackground(backgroundReference.id) ? 'official' : 'custom') : null,
        backgroundAssetVersion: backgroundReference && findOfficialBackground(backgroundReference.id) ? findOfficialBackground(backgroundReference.id)?.version : null,
        builtInSceneId: personalization.builtInSceneId,
        niche: personalization.niche,
        voicePersonality: personalization.voicePersonality,
        storyboard: personalization.storyboard,
        callToAction: personalization.callToAction,
        audioTreatment: personalization.audioTreatment,
        customCta: personalization.callToAction === 'custom' ? personalization.customCta : null,
        productFact: personalization.productFact || null,
        promptArchitecture: 'pawarna-masterprompt-director-v10',
        legacyScriptFieldsIgnored: true,
        creatorPresetId: verifiedCreatorPresetId,
        creatorProfileId: verifiedCreatorProfile?.id || null,
        creatorProfileVersion: verifiedCreatorProfile?.version || null,
        creatorProfileName: verifiedCreatorProfile?.name || null,
      },
    });

    if (admission.isDuplicate) {
      return NextResponse.json({
        success: true,
        jobId: admission.jobId,
        providerTaskId: admission.providerTaskId || null,
        provider: providerAdapter.name,
        styleId: style.id,
        styleName: style.name,
        status: admission.status || 'PROCESSING',
        reservedCredits: admission.requiredCredits || requiredCredits,
        isDuplicateSubmission: true,
      });
    }

    if (!admission.success) {
      if (admission.concurrencyLimitReached) {
        return NextResponse.json({ error: admission.error }, { status: 429 });
      }
      if (admission.insufficientCredits) {
        return NextResponse.json({ error: admission.error }, { status: 402 });
      }
      return NextResponse.json({ error: admission.error || 'Ralat pendaftaran tugasan video.' }, { status: 400 });
    }

    if (verifiedCreatorProfile && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const snapshot = { creatorProfile: { id: verifiedCreatorProfile.id, name: verifiedCreatorProfile.name, version: verifiedCreatorProfile.version, settings: personalization }, styleId: style.id, admittedAt: new Date().toISOString() };
      const linked = await fetch(`${process.env.SUPABASE_URL}/rest/v1/video_jobs?id=eq.${encodeURIComponent(jobId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}`, { method:'PATCH', headers:{ apikey:key, Authorization:`Bearer ${key}`, 'Content-Type':'application/json' }, body:JSON.stringify({ creator_profile_id:verifiedCreatorProfile.id, generation_snapshot:snapshot }) });
      if (!linked.ok) console.warn(`[AffiMatik profile snapshot] job=${jobId} profile link HTTP ${linked.status}; immutable input_options remain available.`);
    }

    // 8. Nexabot always enters the database-backed global queue first.
    if (providerAdapter.name === 'nexabot') {
      await dispatchNexabotQueueCapacity();
      const current = await DurableStore.getJob(jobId);
      const processing = current?.status === 'PROCESSING' && Boolean(current.providerTaskId);
      return NextResponse.json({
        success: true, jobId, providerTaskId: current?.providerTaskId || null,
        provider: providerAdapter.name, styleId: style.id, styleName: style.name,
        status: processing ? 'PROCESSING' : current?.status || 'QUEUED', queued: !processing,
        reservedCredits: requiredCredits,
        message: processing ? 'Nexabot telah menerima tugasan dan sedang menjana video.'
          : 'Tugasan anda selamat dalam giliran. Anda boleh meninggalkan halaman ini dan kembali kemudian.',
      }, { status: processing ? 200 : 202 });
    }

    // Compatibility path only; RunningHub remains publicly disabled.
    const idempotencyKey = `idem_${jobId}`;
    const mainImage = savedImageUrl || String(imageKeys[0]);
    const personalizationReferences = [avatarReference?.source, backgroundReference?.source].filter((value): value is string => Boolean(value));
    let submitResult;
    try {
      submitResult = await providerAdapter.submit({
        jobId,
        idempotencyKey,
        workspaceId,
        prompt: compiled.providerPrompt,
        durationSeconds: durationSeconds as any,
        aspectRatio: '9:16',
        mainImageKeyOrUrl: mainImage,
        referenceImageKeysOrUrls: personalizationReferences.length > 0 ? personalizationReferences : imageKeys.slice(1, 3),
      });

      // Immediately persist providerTaskId and transition status to PROCESSING
      await DurableStore.updateJobStatus(jobId, {
        providerTaskId: submitResult.providerTaskId,
        status: 'PROCESSING',
      });
    } catch (submitErr: unknown) {
      const technicalDetail = submitErr instanceof Error ? submitErr.message : String(submitErr);
      const failure = describeCustomerFailure(submitErr);
      const retry = await scheduleOrFinalizeProviderFailure(jobId, null, submitErr);
      console.error(`[AffiMatik provider dispatch] job=${jobId} provider=${providerAdapter.name} category=${failure.category}: ${technicalDetail.slice(0, 1000)}`);
      if (retry.retryScheduled) return NextResponse.json({
        success: true, jobId, provider: providerAdapter.name, styleId: style.id, styleName: style.name,
        status: 'SUBMITTING', retryScheduled: true, retryCount: retry.retryCount, maxRetries: retry.maxRetries,
        nextRetryAt: retry.nextRetryAt, reservedCredits: requiredCredits,
        message: `Pelayan Nexabot sedang terganggu. Cubaan semula automatik ${retry.retryCount} daripada ${retry.maxRetries} telah dijadualkan. Kredit masih ditempah dan tidak dicaj dua kali.`,
      }, { status: 202 });
      return NextResponse.json({
        error: `${failure.headline}. ${failure.message} ${failure.creditNotice} ${failure.retryGuidance}`,
        failure,
        creditRestored: retry.creditRestored === true,
        jobId,
      }, { status: 503 });
    }

    // 11. Customer-Safe Response
    const baseResponse: Record<string, unknown> = {
      success: true,
      jobId,
      providerTaskId: submitResult.providerTaskId,
      provider: providerAdapter.name,
      styleId: style.id,
      styleName: style.name,
      status: 'PROCESSING',
      reservedCredits: requiredCredits,
      estimatedWaitSeconds: submitResult.estimatedWaitSeconds || 45,
    };

    if (isSuperAdmin) {
      baseResponse.compiledPrompt = compiled.providerPrompt;
      baseResponse.audioDirective = compiled.audioDirective;
    }

    return NextResponse.json(baseResponse);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const providerTaskId = searchParams.get('providerTaskId');
  const jobId = searchParams.get('jobId');
  const listMode = searchParams.get('list');

  // Authenticate session
  const session = await getSessionFromRequest(req);

  // 1. Polling a Specific Job (Strict Ownership Verification)
  if (providerTaskId || jobId) {
    if (!session) {
      return NextResponse.json(
        { error: 'Akses Ditolak: Anda mesti log masuk untuk menyemak status tugasan.' },
        { status: 401 }
      );
    }

    // Strict Database Lookup: Task must exist in the database
    let job = null;
    if (jobId) {
      job = await DurableStore.getJob(jobId);
    } else if (providerTaskId) {
      job = await DurableStore.getJobByProviderTaskId(providerTaskId, session.workspaceId);
    }

    // If job does not exist in our system, return 404
    if (!job) {
      return NextResponse.json(
        { error: 'Tugasan video tidak ditemui dalam pangkalan data.' },
        { status: 404 }
      );
    }

    // Enforce Tenant Ownership: Reject cross-workspace inspection
    if (job.workspaceId !== session.workspaceId && session.role !== 'superadmin') {
      return NextResponse.json(
        { error: 'Akses Ditolak: Anda tidak mempunyai kebenaran melihat tugasan akaun lain.' },
        { status: 403 }
      );
    }

    if (job.status === 'COMPLETED' && job.videoObjectKey) {
      return NextResponse.json({ jobId: job.id, provider: job.provider, status: 'COMPLETED', output: { videoUrl: `/api/videos/${job.id}/stream` } });
    }
    if (job.status === 'FAILED' && job.provider === 'nexabot' && job.providerTaskId &&
        Date.now() - new Date(job.createdAt).getTime() <= 24 * 60 * 60 * 1000) {
      try {
        const recoveryAdapter = router.resolveProvider(job.durationSeconds as 10 | 15, job.provider, session.role === 'superadmin');
        const recoveryStatus = await recoveryAdapter.getStatus(job.providerTaskId);
        if (recoveryStatus.normalizedStatus === 'COMPLETED') {
          const recoveryOutput = await recoveryAdapter.getOutputs(job.providerTaskId);
          if (recoveryOutput?.videoUrl && await persistLateCompletedVideo(job, recoveryOutput.videoUrl, recoveryStatus.rawStatus)) {
            return NextResponse.json({
              jobId: job.id, provider: job.provider, status: 'COMPLETED',
              output: { videoUrl: `/api/videos/${job.id}/stream` }, lateRecovery: true,
              creditRestored: true,
              message: 'Video siap lewat dan berjaya diselamatkan. Kredit yang telah dipulangkan tidak dicaj semula.',
            });
          }
        }
      } catch (recoveryError) {
        console.warn('[Jobs] Late Nexabot completion check failed:', recoveryError instanceof Error ? recoveryError.message : String(recoveryError));
      }
    }
    if (job.status === 'QA_PENDING' || job.status === 'REJECTED' || job.status === 'FAILED') {
      const failure = job.status === 'FAILED' ? describeCustomerFailure(job.errorMessage) : undefined;
      return NextResponse.json({
        jobId: job.id,
        provider: job.provider,
        status: job.status,
        error: job.errorMessage || undefined,
        failure,
        creditRestored: job.status === 'FAILED',
      });
    }

    try {
      // A customer keeping the status view open can advance a due retry even
      // if the scheduled reconciler is delayed. The database claim is atomic.
      if (job.provider === 'nexabot' && !job.providerTaskId && job.nextRetryAt &&
          new Date(job.nextRetryAt).getTime() <= Date.now()) {
        await dispatchDueProviderRetry(job);
        job = await DurableStore.getJob(job.id) || job;
      }
      const activeTaskId = job.providerTaskId;
      if (!activeTaskId) {
        return NextResponse.json({
          jobId: job.id,
          status: job.status,
          rawStatus: job.status === 'QUEUED'
            ? 'Dalam giliran Nexabot. Kredit telah ditempah sekali dan tugasan kekal selamat selepas refresh.'
            : job.submissionUncertain
              ? 'Status penerimaan Nexabot belum dapat dipastikan. Sistem tidak akan menghantar video berbayar kedua secara automatik.'
              : job.nextRetryAt
                ? 'Gangguan pelayan Nexabot dikesan. AffiMatik akan cuba semula secara berkala sehingga pembekal pulih.'
                : 'Menunggu dispatch pembekal...',
          queued: job.status === 'QUEUED', submissionUncertain: job.submissionUncertain,
          retryScheduled: Boolean(job.nextRetryAt), retryCount: job.retryCount || 0,
          maxRetries: job.maxRetries || 3, nextRetryAt: job.nextRetryAt,
          message: job.errorMessage,
        });
      }

      // Query provider adapter using the validated job's providerTaskId
      const adapter = router.resolveProvider(job.durationSeconds as 10 | 15, job.provider, session.role === 'superadmin');
      const statusRes = await adapter.getStatus(activeTaskId);

      let outputRes = null;
      if (statusRes.normalizedStatus === 'COMPLETED') {
        outputRes = await adapter.getOutputs(activeTaskId);

        if (outputRes?.videoUrl && (job.status !== 'COMPLETED' || !job.videoObjectKey)) {
          const persisted = await persistCompletedVideo(job, outputRes.videoUrl, statusRes.rawStatus);
          if (!persisted) {
            const latest = await DurableStore.getJob(job.id);
            if (latest?.status === 'FAILED') {
              return NextResponse.json({ jobId: job.id, provider: job.provider, status: 'FAILED', error: latest.errorMessage });
            }
            throw new Error('Penyelesaian kredit belum berjaya. Tugasan akan dicuba semula.');
          }
          if (job.provider !== 'mock' && process.env.NODE_ENV === 'production' && !process.env.VITEST) {
            outputRes = { ...outputRes, videoUrl: `/api/videos/${job.id}/stream` };
          }
        }
      } else if (statusRes.normalizedStatus === 'FAILED') {
        const grace = await deferProvisionalProviderFailure(job, statusRes.errorMessage || statusRes.rawStatus);
        if (grace.deferred) return NextResponse.json({
          jobId: job.id, providerTaskId: activeTaskId, provider: job.provider,
          status: 'PROCESSING', progress: statusRes.progressPercent,
          rawStatus: 'Sedang menjana video AI...',
          terminalConfirmationPending: true, retryAfterMs: grace.retryAfterMs,
        });
        const failure = describeCustomerFailure(statusRes.errorMessage || statusRes.rawStatus);
        const retry = await scheduleOrFinalizeProviderFailure(job.id, activeTaskId, statusRes.errorMessage || statusRes.rawStatus);
        if (retry.retryScheduled || retry.staleObservation) return NextResponse.json({
          jobId: job.id, provider: job.provider, status: 'SUBMITTING', retryScheduled: true,
          retryCount: retry.retryCount, maxRetries: retry.maxRetries, nextRetryAt: retry.nextRetryAt,
          rawStatus: 'Nexabot tidak menyiapkan cubaan ini. AffiMatik akan cuba semula secara automatik; kredit kekal selamat.',
        });
        return NextResponse.json({
          jobId: job.id,
          providerTaskId: activeTaskId,
          provider: job.provider,
          status: 'FAILED',
          rawStatus: statusRes.rawStatus,
          error: `${failure.headline}. ${failure.message}`,
          failure,
          creditRestored: retry.creditRestored === true,
        });
      }

      return NextResponse.json({
        jobId: job.id,
        providerTaskId: activeTaskId,
        provider: job.provider,
        status: statusRes.normalizedStatus,
        progress: statusRes.progressPercent,
        rawStatus: statusRes.rawStatus,
        output: outputRes,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Muat naik storan gagal|Video tersimpan tidak dapat dibaca semula/i.test(msg)) {
        return NextResponse.json({ jobId: job.id, provider: job.provider, status: 'PROCESSING',
          rawStatus: 'Video sudah dijana. AffiMatik sedang menyimpan hasil dan akan cuba semula secara automatik.' });
      }
      if (!isRetryableProviderFailure(msg)) {
        const final = await scheduleOrFinalizeProviderFailure(job.id, job.providerTaskId || null, err);
        return NextResponse.json({ jobId: job.id, provider: job.provider, status: 'FAILED',
          error: customerFailureMessage(err), creditRestored: final.creditRestored === true }, { status: 503 });
      }
      return NextResponse.json({ jobId: job.id, provider: job.provider, status: 'PROCESSING',
        rawStatus: 'Sambungan status Nexabot terganggu sementara. Sistem latar belakang akan menyemak semula secara automatik.',
        providerNotice: msg.slice(0, 160) });
    }
  }

  // 2. Fetch User's Recent Production Queue
  if (listMode && session) {
    const jobs = await DurableStore.listJobs(session.workspaceId, 20);
    return NextResponse.json({ jobs: jobs.map((job) => ({
      ...job,
      styleName: getVideoStyle(job.styleId)?.name || job.styleName,
    })) });
  }

  // 3. Public Service & Style Registry Catalogue Summary
  const styles = getAllVideoStyles();
  return NextResponse.json({
    status: 'ONLINE',
    brand: 'AffiMatik by Pawarna',
    tagline: 'Affiliate Jadi Automatik',
    version: '3.0.0',
    buildCommit: process.env.CF_PAGES_COMMIT_SHA || 'ab4cdaf',
    catalogueSummary: {
      totalStyles: styles.length,
      qualityVerified: styles.filter((s) => s.qualityStatus === 'quality_verified').length,
      promptValidated: styles.filter((s) => s.qualityStatus === 'prompt_validated').length,
      videoTested: styles.filter((s) => s.qualityStatus === 'video_tested').length,
    },
    availableStyles: styles.map((s) => ({
      id: s.id,
      name: s.name,
      benefit: s.benefit,
      category: s.category,
      duration: s.durationSeconds,
      engine: s.engine,
      audioMode: s.audioMode,
      qualityStatus: s.qualityStatus,
      previewVideoUrl: s.previewVideoUrl || null,
    })),
  });
}

export async function DELETE(req: NextRequest) {
  const session=await getSessionFromRequest(req);
  if(!session)return NextResponse.json({error:'Sila log masuk untuk membatalkan tugasan.'},{status:401});
  const jobId=new URL(req.url).searchParams.get('jobId')||'';
  if(!/^[0-9a-f-]{36}$/i.test(jobId))return NextResponse.json({error:'ID tugasan tidak sah.'},{status:400});
  const job=await DurableStore.getJob(jobId);
  if(!job||job.workspaceId!==session.workspaceId)return NextResponse.json({error:'Tugasan tidak ditemui.'},{status:404});
  const result=await DurableStore.cancelQueuedNexabotJob(jobId,session.workspaceId);
  if(!result.success)return NextResponse.json({error:result.error==='ONLY_WAITING_JOB_CAN_BE_CANCELLED'?'Hanya tugasan yang masih dalam giliran boleh dibatalkan.':result.error},{status:409});
  return NextResponse.json({success:true,jobId,creditRestored:true,message:'Tugasan dibatalkan sebelum dihantar dan kredit telah dipulangkan.'});
}
