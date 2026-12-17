require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");
const OpenAI = require("openai");
const multer = require("multer");
const crypto = require("crypto");
const { startSubscriptionReminder310 } = require("./subscriptionReminder310V107");

const { processMessage } = require("./assistant/brain");
const memoryStore = require("./assistant/memoryStore");
const cacheStore = require("./assistant/cacheStore");
const { diagnoseDeveloperSnapshot } = require("./developer/diagnose");

const app = express();

const stsMultipartUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
});

const adsCreativeUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 8 * 1024 * 1024,
  },
});

const businessCardPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 8 * 1024 * 1024,
  },
});


/*
 * BUSINESS_CLAIM_DOCUMENT_UPLOAD_V1
 *
 * Ownership proof documents are accepted only through
 * authenticated AUTODEAR backend routes.
 *
 * Storage bucket itself remains PRIVATE.
 */
const businessClaimDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024,
  },
});

const vehicleCheckCache = new Map();
const geocodeCache = new Map();
const routeDistanceCache = new Map();

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
    })
  : null;

// AUTODEAR_AUTOREPLY_AI_V3924: generation only; no worker or message sending.
const generateAutoreplyV3924 = require("./autoreply/autoreplyV3924").createGenerator({
  client: openai,
});

const PORT = Number(process.env.PORT || process.env.AUTODEAR_AI_PORT || 3010);

const supabaseUrl = process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL || "";
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ||
  "";

const supabase = supabaseUrl && supabaseKey
  ? createClient(supabaseUrl, supabaseKey)
  : null;

/*
 * Financial / privileged Supabase client.
 *
 * IMPORTANT:
 * Never fall back to anon here.
 * Bonus spending RPC is executable only by service_role.
 */
const supabaseServiceRoleKey =
  String(
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ""
  ).trim();

const supabaseServiceRole =
  supabaseUrl && supabaseServiceRoleKey
    ? createClient(
        supabaseUrl,
        supabaseServiceRoleKey,
        {
          auth: {
            persistSession: false,
            autoRefreshToken: false,
          },
        }
      )
    : null;


/*
 * AUTODEAR bonus economics.
 *
 * Deal rewards are calculated only from revenue actually earned
 * by AUTODEAR, never from the customer's gross service bill.
 *
 * These are server-side safety limits. The client must never be
 * trusted to provide or override them.
 */
const AUTODEAR_BONUS_ECONOMICS = Object.freeze({
  customerCashbackPercent: 10,
  maxDealBonusRevenuePercent: 25,
  maxDealBonus: 250,
  lifetimeDays: 365,
});

function calculateAutodearDealBonus(platformRevenue) {
  const revenue =
    Number(platformRevenue);

  if (
    !Number.isFinite(revenue) ||
    revenue <= 0
  ) {
    return 0;
  }

  const requested =
    Math.max(
      0,
      Math.round(
        revenue *
          AUTODEAR_BONUS_ECONOMICS
            .customerCashbackPercent /
          100
      )
    );

  const revenueSafetyCap =
    Math.max(
      0,
      Math.floor(
        revenue *
          AUTODEAR_BONUS_ECONOMICS
            .maxDealBonusRevenuePercent /
          100
      )
    );

  const absoluteCap =
    Math.max(
      0,
      Math.floor(
        AUTODEAR_BONUS_ECONOMICS
          .maxDealBonus
      )
    );

  return Math.min(
    requested,
    revenueSafetyCap,
    absoluteCap
  );
}

function isTransientSupabaseReadError(error) {
  const message =
    String(
      error?.message ||
      ""
    )
      .trim()
      .toLowerCase();

  return (
    message.includes(
      "gateway timeout"
    ) ||
    message.includes(
      "bad gateway"
    ) ||
    message.includes(
      "service unavailable"
    ) ||
    message.includes(
      "fetch failed"
    ) ||
    message.includes(
      "econnreset"
    ) ||
    message.includes(
      "etimedout"
    )
  );
}

async function supabaseReadWithRetry(
  operation,
  context = "unknown"
) {
  const firstResult =
    await operation();

  if (
    !firstResult?.error ||
    !isTransientSupabaseReadError(
      firstResult.error
    )
  ) {
    return firstResult;
  }

  console.warn(
    "[AUTODEAR][SUPABASE_READ_RETRY]",
    {
      context,
      attempt: 2,
      message:
        firstResult.error?.message ||
        null,
    }
  );

  await new Promise(
    (resolve) =>
      setTimeout(
        resolve,
        350
      )
  );

  return operation();
}

const supabaseAnonKey =
  process.env.SUPABASE_ANON_KEY ||
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ||
  "";

const supabaseAuth =
  supabaseUrl && supabaseAnonKey
    ? createClient(
        supabaseUrl,
        supabaseAnonKey,
        {
          auth: {
            persistSession: false,
            autoRefreshToken: false,
          },
        }
      )
    : null;

app.use(cors());

/*
 * Диагностика СТС ДО express.json().
 *
 * Это принципиально важно:
 * route /api/vehicle/read-sts запускается только после того,
 * как Express полностью получил и разобрал JSON body.
 *
 * Если большой base64-запрос с телефона зависнет при загрузке
 * или оборвётся раньше, route-логов мы вообще не увидим.
 */
app.use((req, res, next) => {
  if (
    req.method === "POST" &&
    req.originalUrl?.startsWith(
      "/api/vehicle/read-sts"
    )
  ) {
    const startedAt = Date.now();

    console.log(
      "[AUTODEAR][STS_RAW][REQUEST_BEGIN]",
      {
        contentLength:
          req.headers["content-length"] || null,
        contentType:
          req.headers["content-type"] || null,
        userAgent:
          req.headers["user-agent"] || null,
      }
    );

    req.on("aborted", () => {
      console.warn(
        "[AUTODEAR][STS_RAW][REQUEST_ABORTED]",
        {
          ms: Date.now() - startedAt,
          complete: req.complete,
          readableEnded: req.readableEnded,
        }
      );
    });

    req.on("end", () => {
      console.log(
        "[AUTODEAR][STS_RAW][REQUEST_BODY_END]",
        {
          ms: Date.now() - startedAt,
          complete: req.complete,
        }
      );
    });

    res.on("finish", () => {
      console.log(
        "[AUTODEAR][STS_RAW][RESPONSE_FINISH]",
        {
          ms: Date.now() - startedAt,
          statusCode: res.statusCode,
        }
      );
    });
  }

  next();
});


/*
 * POST_BODY_ARRIVAL_DIAGNOSTIC_V1
 *
 * Только диагностика.
 * Не читает и не изменяет req.body.
 * Проверяем, доходит ли непустой POST
 * до Node/Render и какие транспортные
 * заголовки реально приходят.
 */
app.use((req, res, next) => {
  if (
    req.method === "POST" &&
    req.originalUrl?.startsWith(
      "/api/debug/photo-binary"
    )
  ) {
    const startedAt = Date.now();

    console.log(
      "[AUTODEAR][POST_BODY_ARRIVAL][REQUEST]",
      JSON.stringify({
        url:
          req.originalUrl,

        contentType:
          req.headers?.["content-type"] ||
          null,

        contentLength:
          req.headers?.["content-length"] ||
          null,

        transferEncoding:
          req.headers?.["transfer-encoding"] ||
          null,

        expect:
          req.headers?.["expect"] ||
          null,

        userAgent:
          req.headers?.["user-agent"] ||
          null,
      })
    );

    req.once(
      "end",
      () => {
        console.log(
          "[AUTODEAR][POST_BODY_ARRIVAL][END]",
          JSON.stringify({
            url:
              req.originalUrl,

            elapsedMs:
              Date.now() -
              startedAt,
          })
        );
      }
    );

    req.once(
      "aborted",
      () => {
        console.warn(
          "[AUTODEAR][POST_BODY_ARRIVAL][ABORTED]",
          JSON.stringify({
            url:
              req.originalUrl,

            elapsedMs:
              Date.now() -
              startedAt,
          })
        );
      }
    );

    req.once(
      "error",
      (error) => {
        console.error(
          "[AUTODEAR][POST_BODY_ARRIVAL][ERROR]",
          JSON.stringify({
            url:
              req.originalUrl,

            message:
              error?.message ||
              String(error),

            elapsedMs:
              Date.now() -
              startedAt,
          })
        );
      }
    );
  }

  next();
});


/*
 * PHOTO_BINARY_204_DIAGNOSTIC_V1
 *
 * Диагностика Android binary upload.
 *
 * Принимаем тело полностью, ничего не сохраняем
 * и после req.end возвращаем HTTP 204 без тела ответа.
 */
app.post(
  "/api/debug/photo-binary-204",
  (req, res) => {
    const startedAt =
      Date.now();

    let bytes = 0;

    console.log(
      "[AUTODEAR][PHOTO_204][REQUEST]",
      JSON.stringify({
        contentType:
          req.headers?.["content-type"] ||
          null,

        contentLength:
          req.headers?.["content-length"] ||
          null,

        transferEncoding:
          req.headers?.["transfer-encoding"] ||
          null,

        userAgent:
          req.headers?.["user-agent"] ||
          null,
      })
    );

    req.on(
      "data",
      (chunk) => {
        bytes +=
          Buffer.isBuffer(chunk)
            ? chunk.length
            : Buffer.byteLength(
                String(chunk)
              );
      }
    );

    req.once(
      "aborted",
      () => {
        console.warn(
          "[AUTODEAR][PHOTO_204][ABORTED]",
          JSON.stringify({
            bytes,
            elapsedMs:
              Date.now() -
              startedAt,
          })
        );
      }
    );

    req.once(
      "error",
      (error) => {
        console.error(
          "[AUTODEAR][PHOTO_204][ERROR]",
          JSON.stringify({
            bytes,
            message:
              error?.message ||
              String(error),

            elapsedMs:
              Date.now() -
              startedAt,
          })
        );
      }
    );

    req.once(
      "end",
      () => {
        console.log(
          "[AUTODEAR][PHOTO_204][END]",
          JSON.stringify({
            bytes,
            elapsedMs:
              Date.now() -
              startedAt,
          })
        );

        res
          .status(204)
          .end();
      }
    );
  }
);

app.use(express.json({ limit: "12mb" }));

/*
 * PHONE_NORMALIZED_BACKEND_GUARD_V1
 *
 * Формат должен совпадать с
 * public.autodear_normalize_ru_phone(...)
 * в PostgreSQL.
 */
function normalizeRuPhone(value) {
  let digits =
    String(value || "")
      .replace(/\D/g, "");

  if (!digits) {
    return null;
  }

  if (
    digits.length === 11 &&
    digits.startsWith("8")
  ) {
    digits =
      `7${digits.slice(1)}`;
  }

  if (digits.length === 10) {
    digits =
      `7${digits}`;
  }

  if (
    digits.length !== 11 ||
    !digits.startsWith("7")
  ) {
    return null;
  }

  return `+${digits}`;
}


/*
 * AUTODEAR Auth registration proxy.
 *
 * На реальном iPhone прямой POST к Supabase /auth/v1/signup
 * может обрываться на транспортном уровне.
 *
 * Поэтому мобильное приложение создаёт аккаунт через
 * api.autodear.ru, а сервер уже выполняет штатный
 * Supabase Auth signUp.
 *
 * ВАЖНО:
 * здесь используется supabaseAuth (anon key), а не
 * service-role admin API. Таким образом сохраняются
 * обычные правила регистрации Supabase.
 */
app.post("/api/auth/register", async (req, res) => {
  const startedAt = Date.now();

  const name =
    String(req.body?.name || "").trim();

  const email =
    String(req.body?.email || "")
      .trim()
      .toLowerCase();

  const password =
    String(req.body?.password || "");

  const phone =
    String(req.body?.phone || "").trim();

  const phoneNormalized =
    normalizeRuPhone(phone);

  const role =
    String(req.body?.role || "user").trim();

  const city =
    String(req.body?.city || "").trim();

  /*
   * AUTH_REGISTER_REFERRAL_SERVER_V3
   *
   * Invite code is interpreted only by the trusted backend.
   */
  const inviteCode =
    String(
      req.body?.inviteCode ||
        ""
    )
      .trim()
      .toUpperCase();

  console.log(
    "[AUTODEAR][AUTH_REGISTER][BEGIN]",
    {
      email,
      role,
      hasName: Boolean(name),
      hasPhone: Boolean(phone),
    }
  );

  if (!supabaseAuth) {
    return res.status(503).json({
      ok: false,
      error: "AUTH_SERVICE_NOT_CONFIGURED",
      message:
        "Сервис регистрации временно недоступен.",
    });
  }

  if (!email || !password || !name) {
    return res.status(400).json({
      ok: false,
      error: "AUTH_REGISTER_FIELDS_REQUIRED",
      message:
        "Заполните имя, email и пароль.",
    });
  }

  if (
    phone &&
    !phoneNormalized
  ) {
    return res.status(400).json({
      ok: false,
      error:
        "AUTH_REGISTER_PHONE_INVALID",
      conflictField:
        "phone",
      message:
        "Укажите корректный номер телефона в формате +7.",
    });
  }

  if (
    role !== "user" &&
    role !== "business"
  ) {
    return res.status(400).json({
      ok: false,
      error: "AUTH_REGISTER_ROLE_INVALID",
      message:
        "Недопустимый тип аккаунта.",
    });
  }

  /*
   * AUTH_REGISTER_REFERRAL_RECOVERY_V4
   *
   * Trusted pending marker allows only an interrupted
   * registration created by this endpoint to resume.
   *
   * Ordinary existing AUTODEAR accounts still return 409.
   */
  let registrationRecoveryUser =
    null;

  /*
   * AUTH_REGISTER_EXISTING_ACCOUNT_GUARD_V1
   *
   * Регистрация никогда не должна превращаться
   * во вход в уже существующий аккаунт.
   *
   * До Auth signUp проверяем AUTODEAR profile
   * по email и телефону.
   */
  if (!supabase) {
    return res.status(503).json({
      ok: false,
      error: "AUTH_PROFILE_SERVICE_NOT_CONFIGURED",
      message:
        "Сервис профилей временно недоступен.",
    });
  }

  try {
    const {
      data: existingByEmail,
      error: existingEmailError,
    } = await supabase
      .from("profiles")
      .select(
        "id,auth_user_id,email,phone,role"
      )
      .eq(
        "email",
        email
      )
      .limit(1)
      .maybeSingle();

    if (existingEmailError) {
      throw existingEmailError;
    }

    let existingByPhone = null;

    if (phoneNormalized) {
      const {
        data: phoneProfile,
        error: existingPhoneError,
      } = await supabase
        .from("profiles")
        .select(
          "id,auth_user_id,email,phone,phone_normalized,role"
        )
        .eq(
          "phone_normalized",
          phoneNormalized
        )
        .limit(1)
        .maybeSingle();

      if (existingPhoneError) {
        throw existingPhoneError;
      }

      existingByPhone =
        phoneProfile || null;
    }

    const emailExists =
      Boolean(existingByEmail);

    const phoneExists =
      Boolean(existingByPhone);

    if (
      emailExists ||
      phoneExists
    ) {
      const conflictField =
        emailExists &&
        phoneExists
          ? "email_phone"
          : emailExists
            ? "email"
            : "phone";

      const emailProfileId =
        String(
          existingByEmail?.id ||
          ""
        ).trim();

      const phoneProfileId =
        String(
          existingByPhone?.id ||
          ""
        ).trim();

      const sameExistingProfile =
        !emailExists ||
        !phoneExists ||
        (
          emailProfileId &&
          emailProfileId ===
            phoneProfileId
        );

      const recoveryProfile =
        sameExistingProfile
          ? (
              existingByEmail ||
              existingByPhone ||
              null
            )
          : null;

      const recoveryAuthUserId =
        String(
          recoveryProfile
            ?.auth_user_id ||
          recoveryProfile?.id ||
          ""
        ).trim();

      if (recoveryAuthUserId) {
        const {
          data:
            recoveryAuthData,
          error:
            recoveryAuthError,
        } =
          await supabase
            .auth
            .admin
            .getUserById(
              recoveryAuthUserId
            );

        if (
          !recoveryAuthError &&
          recoveryAuthData
            ?.user
            ?.id
        ) {
          const candidate =
            recoveryAuthData.user;

          const appMetadata =
            candidate
              .app_metadata ||
            {};

          const recoveryState =
            String(
              appMetadata
                .autodear_registration_state ||
              ""
            ).trim();

          const storedInviteCode =
            String(
              appMetadata
                .autodear_registration_invite_code ||
              ""
            )
              .trim()
              .toUpperCase();

          const storedRole =
            String(
              appMetadata
                .autodear_registration_role ||
              ""
            ).trim();

          const authEmail =
            String(
              candidate.email ||
              ""
            )
              .trim()
              .toLowerCase();

          if (
            recoveryState ===
              "pending" &&
            storedInviteCode ===
              inviteCode &&
            storedRole === role &&
            authEmail === email
          ) {
            registrationRecoveryUser =
              candidate;

            console.warn(
              "[AUTODEAR][AUTH_REGISTER][RECOVERY_RESUME]",
              {
                email,
                userId:
                  candidate.id,
                inviteCodeUsed:
                  Boolean(
                    inviteCode
                  ),
              }
            );
          }
        } else if (
          recoveryAuthError
        ) {
          console.warn(
            "[AUTODEAR][AUTH_REGISTER][RECOVERY_LOOKUP_FAILED]",
            {
              email,
              userId:
                recoveryAuthUserId,
              message:
                recoveryAuthError
                  ?.message ||
                String(
                  recoveryAuthError
                ),
            }
          );
        }
      }

      if (
        !registrationRecoveryUser
      ) {
        console.warn(
          "[AUTODEAR][AUTH_REGISTER][ACCOUNT_EXISTS]",
          {
            email,
            conflictField,
          }
        );

        return res.status(409).json({
          ok: false,
          error:
            "AUTH_ACCOUNT_EXISTS",
          conflictField,
          message:
            conflictField === "email"
              ? "К указанному email уже привязан аккаунт AUTODEAR."
              : conflictField === "phone"
                ? "К указанному номеру телефона уже привязан аккаунт AUTODEAR."
                : "К указанным email и номеру телефона уже привязан аккаунт AUTODEAR.",
        });
      }
    }
  } catch (lookupError) {
    console.error(
      "[AUTODEAR][AUTH_REGISTER][EXISTING_LOOKUP_ERROR]",
      {
        email,
        message:
          lookupError?.message ||
          String(lookupError),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "AUTH_REGISTER_EXISTING_LOOKUP_FAILED",
      message:
        "Не удалось проверить данные аккаунта. Попробуйте ещё раз.",
    });
  }

  /*
   * Referral and registration bonuses are server-owned
   * financial state. Validate dependencies BEFORE signUp.
   */
  if (!supabaseServiceRole) {
    return res.status(503).json({
      ok: false,
      error:
        "REFERRAL_SERVICE_NOT_CONFIGURED",
      message:
        "Регистрация временно недоступна. Попробуйте позже.",
    });
  }

  const {
    error:
      referralCodesSchemaError,
  } =
    await supabaseServiceRole
      .from(
        "user_referral_codes"
      )
      .select(
        "profile_id"
      )
      .limit(1);

  if (referralCodesSchemaError) {
    console.error(
      "[AUTODEAR][AUTH_REGISTER][REFERRAL_CODES_SCHEMA]",
      {
        code:
          referralCodesSchemaError
            .code ||
          null,
        message:
          referralCodesSchemaError
            .message ||
          null,
      }
    );

    return res.status(503).json({
      ok: false,
      error:
        "REFERRAL_SCHEMA_NOT_READY",
      message:
        "Регистрация временно недоступна. Попробуйте позже.",
    });
  }

  const {
    error:
      referralRelationsSchemaError,
  } =
    await supabaseServiceRole
      .from(
        "user_referrals"
      )
      .select(
        "invited_profile_id"
      )
      .limit(1);

  if (referralRelationsSchemaError) {
    console.error(
      "[AUTODEAR][AUTH_REGISTER][REFERRAL_RELATIONS_SCHEMA]",
      {
        code:
          referralRelationsSchemaError
            .code ||
          null,
        message:
          referralRelationsSchemaError
            .message ||
          null,
      }
    );

    return res.status(503).json({
      ok: false,
      error:
        "REFERRAL_SCHEMA_NOT_READY",
      message:
        "Регистрация временно недоступна. Попробуйте позже.",
    });
  }

  const {
    data:
      registrationBonusSettings,
    error:
      registrationBonusSettingsError,
  } =
    await supabaseServiceRole
      .from(
        "director_bonus_settings"
      )
      .select(
        [
          "registration_bonus",
          "referral_bonus",
          "bonus_lifetime_days",
        ].join(",")
      )
      .eq(
        "id",
        "global"
      )
      .maybeSingle();

  if (
    registrationBonusSettingsError ||
    !registrationBonusSettings
  ) {
    console.error(
      "[AUTODEAR][AUTH_REGISTER][BONUS_SETTINGS]",
      {
        code:
          registrationBonusSettingsError
            ?.code ||
          null,
        message:
          registrationBonusSettingsError
            ?.message ||
          (
            !registrationBonusSettings
              ? "SETTINGS_NOT_FOUND"
              : null
          ),
      }
    );

    return res.status(503).json({
      ok: false,
      error:
        "BONUS_SETTINGS_NOT_READY",
      message:
        "Регистрация временно недоступна. Попробуйте позже.",
    });
  }

  const registrationBonusAmount =
    Math.max(
      0,
      Math.floor(
        Number(
          registrationBonusSettings
            .registration_bonus
        ) ||
        0
      )
    );

  const referralBonusAmount =
    Math.max(
      0,
      Math.floor(
        Number(
          registrationBonusSettings
            .referral_bonus
        ) ||
        0
      )
    );

  const registrationBonusLifetimeDays =
    Math.max(
      1,
      Math.floor(
        Number(
          registrationBonusSettings
            .bonus_lifetime_days
        ) ||
        365
      )
    );

  let referrerProfileId =
    "";

  if (inviteCode) {
    if (
      !/^AD-[A-Z0-9]{8,32}$/.test(
        inviteCode
      )
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "REFERRAL_CODE_INVALID",
        message:
          "Некорректный код приглашения.",
      });
    }

    const {
      data:
        referralCodeRow,
      error:
        referralCodeError,
    } =
      await supabaseServiceRole
        .from(
          "user_referral_codes"
        )
        .select(
          "profile_id,code"
        )
        .eq(
          "code",
          inviteCode
        )
        .maybeSingle();

    if (referralCodeError) {
      console.error(
        "[AUTODEAR][AUTH_REGISTER][REFERRAL_LOOKUP]",
        {
          code:
            referralCodeError
              .code ||
            null,
          message:
            referralCodeError
              .message ||
            null,
        }
      );

      return res.status(503).json({
        ok: false,
        error:
          "REFERRAL_LOOKUP_FAILED",
        message:
          "Не удалось проверить код приглашения. Попробуйте позже.",
      });
    }

    referrerProfileId =
      String(
        referralCodeRow
          ?.profile_id ||
        ""
      ).trim();

    if (!referrerProfileId) {
      return res.status(400).json({
        ok: false,
        error:
          "REFERRAL_CODE_NOT_FOUND",
        message:
          "Код приглашения не найден.",
      });
    }
  }

  const awardRegistrationReferralBonusOnce =
    async ({
      profileId,
      title,
      amount,
      sourceType,
      sourceId,
    }) => {
      const safeAmount =
        Math.max(
          0,
          Math.floor(
            Number(amount) ||
            0
          )
        );

      if (safeAmount <= 0) {
        return {
          awarded: false,
          duplicate: false,
        };
      }

      const {
        data:
          existingBonus,
        error:
          existingBonusError,
      } =
        await supabaseServiceRole
          .from("bonuses")
          .select("id")
          .eq(
            "user_id",
            profileId
          )
          .eq(
            "source_type",
            sourceType
          )
          .eq(
            "source_id",
            sourceId
          )
          .eq(
            "type",
            "income"
          )
          .maybeSingle();

      if (existingBonusError) {
        throw new Error(
          existingBonusError
            .message ||
            "BONUS_LOOKUP_FAILED"
        );
      }

      if (existingBonus) {
        return {
          awarded: false,
          duplicate: true,
        };
      }

      const createdAt =
        new Date();

      const expiresAt =
        new Date(
          createdAt.getTime() +
          registrationBonusLifetimeDays *
            24 *
            60 *
            60 *
            1000
        );

      const {
        error:
          bonusInsertError,
      } =
        await supabaseServiceRole
          .from("bonuses")
          .insert({
            user_id:
              profileId,

            title,

            amount:
              safeAmount,

            type:
              "income",

            expires_at:
              expiresAt
                .toISOString(),

            source_type:
              sourceType,

            source_id:
              sourceId,

            created_at:
              createdAt
                .toISOString(),
          });

      if (bonusInsertError) {
        if (
          String(
            bonusInsertError
              .code ||
            ""
          ) === "23505"
        ) {
          return {
            awarded: false,
            duplicate: true,
          };
        }

        throw new Error(
          bonusInsertError
            .message ||
            "BONUS_INSERT_FAILED"
        );
      }

      return {
        awarded: true,
        duplicate: false,
      };
    };

  try {
    let data = null;
    let error = null;

    if (
      registrationRecoveryUser
    ) {
      data = {
        user:
          registrationRecoveryUser,
        session: null,
      };
    } else {
      const signUpResult =
        await supabaseAuth.auth.signUp({
          email,
          password,
          options: {
            data: {
              name,
              phone,
              role,
            },
          },
        });

      data =
        signUpResult.data;

      error =
        signUpResult.error;
    }

    if (error) {
      const authErrorText =
        String(
          error.message || ""
        )
          .trim()
          .toLowerCase();

      const accountAlreadyExists =
        authErrorText.includes(
          "user already registered"
        ) ||
        authErrorText.includes(
          "already been registered"
        ) ||
        authErrorText.includes(
          "already registered"
        ) ||
        authErrorText.includes(
          "email already"
        );

      if (accountAlreadyExists) {
        return res.status(409).json({
          ok: false,
          error:
            "AUTH_ACCOUNT_EXISTS",
          conflictField:
            "email",
          message:
            "К указанному email уже привязан аккаунт AUTODEAR.",
        });
      }

      console.warn(
        "[AUTODEAR][AUTH_REGISTER][SUPABASE_ERROR]",
        {
          email,
          status:
            error.status || null,
          message:
            error.message || null,
          ms:
            Date.now() - startedAt,
        }
      );

      const status =
        Number(error.status) >= 400 &&
        Number(error.status) < 500
          ? Number(error.status)
          : 400;

      return res.status(status).json({
        ok: false,
        error: "AUTH_REGISTER_FAILED",
        message:
          error.message ||
          "Не удалось создать аккаунт.",
      });
    }

    const user =
      data?.user || null;

    const session =
      data?.session || null;

    if (!user?.id) {
      console.warn(
        "[AUTODEAR][AUTH_REGISTER][NO_USER]",
        {
          email,
          ms:
            Date.now() - startedAt,
        }
      );

      return res.status(502).json({
        ok: false,
        error: "AUTH_REGISTER_NO_USER",
        message:
          "Supabase не вернул созданного пользователя.",
      });
    }

    const isRegistrationRecovery =
      Boolean(
        registrationRecoveryUser
          ?.id
      );

    if (
      !isRegistrationRecovery
    ) {
      const {
        error:
          pendingStateError,
      } =
        await supabase
          .auth
          .admin
          .updateUserById(
            user.id,
            {
              app_metadata: {
                ...(
                  user
                    .app_metadata ||
                  {}
                ),

                autodear_registration_state:
                  "pending",

                autodear_registration_invite_code:
                  inviteCode,

                autodear_registration_role:
                  role,
              },
            }
          );

      if (pendingStateError) {
        console.error(
          "[AUTODEAR][AUTH_REGISTER][RECOVERY_STATE_PENDING_FAILED]",
          {
            email,
            userId:
              user.id,
            message:
              pendingStateError
                ?.message ||
              String(
                pendingStateError
              ),
          }
        );

        /*
         * No AUTODEAR profile/referral/bonus state
         * has been created yet.
         */
        try {
          const {
            error:
              rollbackError,
          } =
            await supabase
              .auth
              .admin
              .deleteUser(
                user.id
              );

          if (rollbackError) {
            console.error(
              "[AUTODEAR][AUTH_REGISTER][RECOVERY_STATE_ROLLBACK_FAILED]",
              {
                email,
                userId:
                  user.id,
                message:
                  rollbackError
                    ?.message ||
                  String(
                    rollbackError
                  ),
              }
            );
          }
        } catch (
          rollbackException
        ) {
          console.error(
            "[AUTODEAR][AUTH_REGISTER][RECOVERY_STATE_ROLLBACK_EXCEPTION]",
            {
              email,
              userId:
                user.id,
              message:
                rollbackException
                  ?.message ||
                String(
                  rollbackException
                ),
            }
          );
        }

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "AUTH_REGISTER_RECOVERY_STATE_FAILED",
            message:
              "Не удалось подготовить регистрацию. Попробуйте ещё раз.",
          });
      }
    }

    if (
      !isRegistrationRecovery
    ) {

    /*
     * Профиль создаём на backend после успешного
     * Supabase Auth signUp.
     *
     * Это важно для мобильных клиентов:
     * успешная регистрация больше не зависит от
     * отдельного клиентского profiles.upsert.
     */
    if (!supabase) {
      console.error(
        "[AUTODEAR][AUTH_REGISTER][PROFILE_CLIENT_MISSING]",
        {
          email,
          userId: user.id,
        }
      );

      return res.status(503).json({
        ok: false,
        error: "AUTH_PROFILE_SERVICE_NOT_CONFIGURED",
        message:
          "Аккаунт создан, но не удалось создать профиль.",
      });
    }

    const {
      error: profileError,
    } = await supabase
      .from("profiles")
      .upsert(
        {
          id: user.id,
          auth_user_id: user.id,
          name,
          email,
          phone,
          role,
          city,
          updated_at: new Date().toISOString(),
        },
        {
          onConflict: "id",
        }
      );

    if (profileError) {

      const profileErrorText =
        [
          profileError?.message,
          profileError?.details,
          profileError?.hint,
        ]
          .filter(Boolean)
          .join(" ");

      const phoneConflict =
        profileError?.code ===
          "23505" &&
        /phone_normalized|profiles_phone_normalized_unique_idx/i.test(
          profileErrorText
        );

      if (phoneConflict) {
        console.warn(
          "[AUTODEAR][AUTH_REGISTER][PHONE_CONFLICT_RACE]",
          {
            email,
            userId:
              user.id,
            phoneNormalized,
          }
        );

        try {
          const {
            error:
              rollbackError,
          } =
            await supabase
              .auth
              .admin
              .deleteUser(
                user.id
              );

          if (rollbackError) {
            console.error(
              "[AUTODEAR][AUTH_REGISTER][PHONE_CONFLICT_ROLLBACK_ERROR]",
              {
                email,
                userId:
                  user.id,
                message:
                  rollbackError
                    ?.message ||
                  String(
                    rollbackError
                  ),
              }
            );
          }
        } catch (
          rollbackException
        ) {
          console.error(
            "[AUTODEAR][AUTH_REGISTER][PHONE_CONFLICT_ROLLBACK_EXCEPTION]",
            {
              email,
              userId:
                user.id,
              message:
                rollbackException
                  ?.message ||
                String(
                  rollbackException
                ),
            }
          );
        }

        return res.status(409).json({
          ok: false,
          error:
            "AUTH_ACCOUNT_EXISTS",
          conflictField:
            "phone",
          message:
            "К указанному номеру телефона уже привязан аккаунт AUTODEAR.",
        });
      }

      console.error(
        "[AUTODEAR][AUTH_REGISTER][PROFILE_ERROR]",
        {
          email,
          userId: user.id,
          code:
            profileError.code || null,
          message:
            profileError.message || null,
          ms:
            Date.now() - startedAt,
        }
      );

      return res.status(500).json({
        ok: false,
        error: "AUTH_REGISTER_PROFILE_FAILED",
        message:
          "Аккаунт создан, но не удалось создать профиль.",
      });
    }

    }

    /*
     * Referral finalization starts only after the
     * canonical AUTODEAR profile exists.
     */
    const {
      data:
        ownReferralCode,
      error:
        ownReferralCodeError,
    } =
      await supabaseServiceRole
        .rpc(
          "autodear_ensure_referral_code",
          {
            p_profile_id:
              user.id,
          }
        );

    if (ownReferralCodeError) {
      throw new Error(
        ownReferralCodeError
          .message ||
        "REFERRAL_CODE_CREATE_FAILED"
      );
    }

    let referralLinked =
      false;

    if (referrerProfileId) {
      if (
        referrerProfileId ===
        user.id
      ) {
        throw new Error(
          "REFERRAL_SELF_NOT_ALLOWED"
        );
      }

      const {
        error:
          relationError,
      } =
        await supabaseServiceRole
          .from(
            "user_referrals"
          )
          .insert({
            invited_profile_id:
              user.id,

            referrer_profile_id:
              referrerProfileId,

            referral_code:
              inviteCode,
          });

      if (relationError) {
        if (
          String(
            relationError
              .code ||
            ""
          ) === "23505"
        ) {
          const {
            data:
              existingRelation,
            error:
              existingRelationError,
          } =
            await supabaseServiceRole
              .from(
                "user_referrals"
              )
              .select(
                [
                  "referrer_profile_id",
                  "referral_code",
                ].join(",")
              )
              .eq(
                "invited_profile_id",
                user.id
              )
              .maybeSingle();

          if (
            existingRelationError ||
            String(
              existingRelation
                ?.referrer_profile_id ||
              ""
            ) !==
              referrerProfileId ||
            String(
              existingRelation
                ?.referral_code ||
              ""
            ) !==
              inviteCode
          ) {
            throw new Error(
              "REFERRAL_RELATION_CONFLICT"
            );
          }
        } else {
          throw new Error(
            relationError
              .message ||
            "REFERRAL_RELATION_CREATE_FAILED"
          );
        }
      }

      referralLinked =
        true;
    }

    const registrationAward =
      await awardRegistrationReferralBonusOnce({
        profileId:
          user.id,

        title:
          "Бонус за регистрацию",

        amount:
          registrationBonusAmount,

        sourceType:
          "registration",

        sourceId:
          String(user.id),
      });

    let referralAward = {
      awarded: false,
      duplicate: false,
    };

    if (referrerProfileId) {
      referralAward =
        await awardRegistrationReferralBonusOnce({
          profileId:
            referrerProfileId,

          title:
            "Бонус за приглашение друга",

          amount:
            referralBonusAmount,

          sourceType:
            "referral_registration",

          sourceId:
            String(user.id),
        });
    }

    const {
      error:
        completionStateError,
    } =
      await supabase
        .auth
        .admin
        .updateUserById(
          user.id,
          {
            app_metadata: {
              ...(
                registrationRecoveryUser
                  ?.app_metadata ||
                user
                  .app_metadata ||
                {}
              ),

              autodear_registration_state:
                "complete",

              autodear_registration_invite_code:
                inviteCode,

              autodear_registration_role:
                role,
            },
          }
        );

    if (completionStateError) {
      throw new Error(
        completionStateError
          ?.message ||
        "AUTH_REGISTER_RECOVERY_COMPLETE_FAILED"
      );
    }

    console.log(
      "[AUTODEAR][AUTH_REGISTER][REFERRAL_FINALIZED]",
      {
        userId:
          user.id,

        inviteCodeUsed:
          Boolean(inviteCode),

        referralLinked,

        ownReferralCode:
          String(
            ownReferralCode ||
            ""
          ),

        registrationBonusAwarded:
          Boolean(
            registrationAward
              ?.awarded
          ),

        registrationBonusDuplicate:
          Boolean(
            registrationAward
              ?.duplicate
          ),

        referralBonusAwarded:
          Boolean(
            referralAward
              ?.awarded
          ),

        referralBonusDuplicate:
          Boolean(
            referralAward
              ?.duplicate
          ),
      }
    );

    console.log(
      "[AUTODEAR][AUTH_REGISTER][OK]",
      {
        email,
        userId: user.id,
        hasSession:
          Boolean(session?.access_token),
        profileCreated: true,
        ms:
          Date.now() - startedAt,
      }
    );

    /*
     * Регистрационный endpoint подтверждает только
     * успешное создание аккаунта.
     *
     * Не отправляем обратно через Cloudflare/React Native
     * большой Supabase user + session payload:
     * на реальном iPhone тело успешного HTTP 200 иногда
     * обрывалось после получения заголовков.
     *
     * После 204 мобильное приложение выполняет обычный
     * signInWithPassword напрямую через Supabase.
     */
    return res.status(204).end();
  } catch (error) {
    console.error(
      "[AUTODEAR][AUTH_REGISTER][EXCEPTION]",
      {
        email,
        message:
          error?.message ||
          String(error),
        ms:
          Date.now() - startedAt,
      }
    );

    return res.status(500).json({
      ok: false,
      error: "AUTH_REGISTER_INTERNAL_ERROR",
      message:
        "Не удалось выполнить регистрацию.",
    });
  }
});

async function resolveAuthenticatedUser(req) {
  const authHeader =
    String(
      req.headers?.authorization || ""
    ).trim();

  if (
    !authHeader
      .toLowerCase()
      .startsWith("bearer ")
  ) {
    return {
      user: null,
      error: "AUTH_TOKEN_REQUIRED",
    };
  }

  const accessToken =
    authHeader
      .slice(7)
      .trim();

  if (!accessToken) {
    return {
      user: null,
      error: "AUTH_TOKEN_REQUIRED",
    };
  }

  if (!supabaseAuth) {
    return {
      user: null,
      error: "AUTH_SERVICE_NOT_CONFIGURED",
    };
  }

  try {
    const {
      data,
      error,
    } = await supabaseAuth.auth.getUser(
      accessToken
    );

    if (
      error ||
      !data?.user?.id
    ) {
      console.warn(
        "[AUTODEAR][AUTH][TOKEN_INVALID]",
        {
          message:
            error?.message ||
            null,
        }
      );

      return {
        user: null,
        error: "AUTH_TOKEN_INVALID",
      };
    }

    return {
      user: data.user,
      error: null,
    };
  } catch (error) {
    console.warn(
      "[AUTODEAR][AUTH][TOKEN_ERROR]",
      {
        message:
          error?.message ||
          String(error),
      }
    );

    return {
      user: null,
      error: "AUTH_TOKEN_INVALID",
    };
  }
}



// REFERRAL_AUTH_CLAIMS_V1
//
// Для реферального кода нужен только проверенный UUID
// пользователя. Полный объект Auth User здесь не нужен.
//
// getClaims() позволяет проверить JWT без отдельного
// Auth API-запроса getUser() на каждый вход в раздел.

async function resolveReferralAuthenticatedUser(req) {
  const authHeader =
    String(
      req.headers?.authorization || ""
    ).trim();

  if (
    !authHeader
      .toLowerCase()
      .startsWith("bearer ")
  ) {
    return {
      user: null,
      error: "AUTH_TOKEN_REQUIRED",
    };
  }

  const accessToken =
    authHeader
      .slice(7)
      .trim();

  if (!accessToken) {
    return {
      user: null,
      error: "AUTH_TOKEN_REQUIRED",
    };
  }

  if (!supabaseAuth) {
    return {
      user: null,
      error: "AUTH_SERVICE_NOT_CONFIGURED",
    };
  }

  try {
    const {
      data,
      error,
    } =
      await supabaseAuth.auth.getClaims(
        accessToken
      );

    const authUserId =
      String(
        data?.claims?.sub || ""
      ).trim();

    if (
      error ||
      !authUserId
    ) {
      console.warn(
        "[AUTODEAR][REFERRAL][CLAIMS_INVALID]",
        {
          code:
            error?.code ||
            null,
          message:
            error?.message ||
            null,
        }
      );

      return {
        user: null,
        error: "AUTH_TOKEN_INVALID",
      };
    }

    return {
      user: {
        id: authUserId,
      },
      error: null,
    };
  } catch (error) {
    console.warn(
      "[AUTODEAR][REFERRAL][CLAIMS_ERROR]",
      {
        message:
          error?.message ||
          String(error),
      }
    );

    return {
      user: null,
      error: "AUTH_TOKEN_INVALID",
    };
  }
}


// REFERRAL_CODE_ENDPOINT_ONE_AUTH_V1
//
// Auth UUID is NOT assumed to be the same as profiles.id.
// Resolve the canonical AUTODEAR personal profile first,
// then create/read its permanent server-owned referral code.
//
app.get(
  "/api/referrals/me/code",
  async (req, res) => {
    const authResult =
      await resolveReferralAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const authUserId =
      String(
        authUser?.id || ""
      ).trim();

    if (!authUserId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    /*
     * Referral code creation is privileged:
     * the RPC is executable only by service_role.
     */
    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error:
          "REFERRAL_SERVICE_NOT_CONFIGURED",
        message:
          "Код приглашения временно недоступен.",
      });
    }

    try {
      // AUTODEAR_REFERRAL_WORKSPACE_SERVER_V3546
      // Never trust UI role, supplied owner UUID or email as authorization.
      const requestedBusinessIdV3546 = String(req.query?.businessWorkspaceId || "").trim();
      let referralOwnerAuthIdV3546 = authUserId;
      if (requestedBusinessIdV3546) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedBusinessIdV3546)) {
          return res.status(400).json({ ok: false, error: "REFERRAL_WORKSPACE_ID_INVALID" });
        }
        const { data: businessV3546, error: businessErrorV3546 } =
          await supabaseServiceRole.from("business_accounts")
            .select("id,auth_user_id")
            .eq("id", requestedBusinessIdV3546).maybeSingle();
        if (businessErrorV3546) {
          return res.status(503).json({ ok: false, error: "REFERRAL_WORKSPACE_LOOKUP_FAILED" });
        }
        const originalOwnerV3546 = String(businessV3546?.auth_user_id || "").trim();
        if (!originalOwnerV3546) {
          return res.status(404).json({ ok: false, error: "REFERRAL_WORKSPACE_NOT_FOUND" });
        }
        if (originalOwnerV3546 !== authUserId) {
          const { data: verifiedLinksV3546, error: linkErrorV3546 } =
            await supabaseServiceRole.from("account_links")
              .select("id")
              .eq("owner_auth_user_id", authUserId)
              .eq("linked_auth_user_id", originalOwnerV3546)
              .eq("link_type", "business")
              .not("verified_at", "is", null)
              .in("business_id", [requestedBusinessIdV3546, originalOwnerV3546])
              .limit(1);
          if (linkErrorV3546) {
            return res.status(503).json({ ok: false, error: "REFERRAL_WORKSPACE_LINK_LOOKUP_FAILED" });
          }
          if (!Array.isArray(verifiedLinksV3546) || verifiedLinksV3546.length === 0) {
            return res.status(403).json({ ok: false, error: "REFERRAL_WORKSPACE_FORBIDDEN" });
          }
        }
        referralOwnerAuthIdV3546 = originalOwnerV3546;
      }
      const {
        data: profile,
        error: profileError,
      } =
        await supabaseServiceRole
          .from("profiles")
          .select(
            "id,auth_user_id"
          )
          .or(
            `auth_user_id.eq.${referralOwnerAuthIdV3546},id.eq.${referralOwnerAuthIdV3546}`
          )
          .limit(1)
          .maybeSingle();

      if (profileError) {
        console.error(
          "[AUTODEAR][REFERRAL_CODE][PROFILE_LOOKUP_FAILED]",
          {
            authUserId,
            code:
              profileError.code ||
              null,
            message:
              profileError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "REFERRAL_PROFILE_LOOKUP_FAILED",
          message:
            "Не удалось загрузить код приглашения.",
        });
      }

      const profileId =
        String(
          profile?.id || ""
        ).trim();

      if (!profileId) {
        return res.status(404).json({
          ok: false,
          error:
            "REFERRAL_PROFILE_NOT_FOUND",
          message:
            "Личный профиль AUTODEAR не найден.",
        });
      }

      // Connected business: read the ORIGINAL OWNER's already issued code.
      // Personal user: leave the legacy RPC path fully unchanged.
      const {
        data: referralCodeRowV3546,
        error: existingCodeErrorV3546,
      } = (requestedBusinessIdV3546 && referralOwnerAuthIdV3546 !== authUserId)
        ? await supabaseServiceRole.from("user_referral_codes")
            .select("code").eq("profile_id", profileId).maybeSingle()
        : { data: null, error: null };
      if (existingCodeErrorV3546) {
        return res.status(503).json({ ok: false, error: "REFERRAL_EXISTING_CODE_LOOKUP_FAILED" });
      }
      if (requestedBusinessIdV3546 && referralOwnerAuthIdV3546 !== authUserId && !referralCodeRowV3546?.code) {
        return res.status(404).json({ ok: false, error: "REFERRAL_BUSINESS_OWNER_CODE_NOT_FOUND" });
      }
      const {
        data: referralCode,
        error: referralCodeError,
      } = (requestedBusinessIdV3546 && referralOwnerAuthIdV3546 !== authUserId)
        ? { data: referralCodeRowV3546.code, error: null }
        : await supabaseServiceRole
          .rpc(
            "autodear_ensure_referral_code",
            {
              p_profile_id:
                profileId,
            }
          );

      if (referralCodeError) {
        console.error(
          "[AUTODEAR][REFERRAL_CODE][ENSURE_FAILED]",
          {
            authUserId,
            profileId,
            code:
              referralCodeError.code ||
              null,
            message:
              referralCodeError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "REFERRAL_CODE_CREATE_FAILED",
          message:
            "Не удалось получить код приглашения.",
        });
      }

      const code =
        String(
          referralCode || ""
        )
          .trim()
          .toUpperCase();

      if (
        !/^AD-[A-Z0-9]{8,32}$/.test(
          code
        )
      ) {
        console.error(
          "[AUTODEAR][REFERRAL_CODE][INVALID_RESULT]",
          {
            authUserId,
            profileId,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "REFERRAL_CODE_INVALID_RESULT",
          message:
            "Код приглашения временно недоступен.",
        });
      }

      return res.status(200).json({
        ok: true,
        code,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][REFERRAL_CODE][UNEXPECTED]",
        {
          authUserId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "REFERRAL_CODE_FAILED",
        message:
          "Не удалось загрузить код приглашения.",
      });
    }
  }
);


// ADMIN_STAFF_AUTH_V1
//
// Все опасные административные операции AUTODEAR
// должны проходить через реальный Supabase Auth token.
//
// Клиентский roleSwitcherStore НЕ является источником
// полномочий и здесь намеренно не используется.
//
async function resolveStaffAccess(
  req,
  requiredRole = "admin"
) {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const authUserId =
    String(
      authUser?.id || ""
    ).trim();

  if (!authUserId) {
    return {
      ok: false,
      status: 401,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    };
  }

  /*
   * staff_accounts доступен только service_role.
   * Не разрешаем административному API молча
   * работать через anon key.
   */
  const serviceRoleKey =
    String(
      process.env
        .SUPABASE_SERVICE_ROLE_KEY ||
      ""
    ).trim();

  if (
    !supabase ||
    !serviceRoleKey
  ) {
    console.error(
      "[AUTODEAR][ADMIN][SERVICE_ROLE_MISSING]",
      {
        authUserId,
        hasSupabase:
          Boolean(supabase),
        hasServiceRole:
          Boolean(serviceRoleKey),
      }
    );

    return {
      ok: false,
      status: 500,
      error:
        "STAFF_SERVICE_ROLE_NOT_CONFIGURED",
    };
  }

  const {
    data: staff,
    error: staffError,
  } =
    await supabase
      .from("staff_accounts")
      .select(
        [
          "auth_user_id",
          "email",
          "roles",
          "is_active",
        ].join(",")
      )
      .eq(
        "auth_user_id",
        authUserId
      )
      .maybeSingle();

  if (staffError) {
    console.error(
      "[AUTODEAR][ADMIN][STAFF_LOOKUP_ERROR]",
      {
        authUserId,
        code:
          staffError.code || null,
        message:
          staffError.message || null,
      }
    );

    return {
      ok: false,
      status: 500,
      error:
        "STAFF_LOOKUP_FAILED",
    };
  }

  if (
    !staff ||
    staff.is_active !== true
  ) {
    console.warn(
      "[AUTODEAR][ADMIN][ACCESS_DENIED]",
      {
        authUserId,
        reason:
          !staff
            ? "STAFF_NOT_FOUND"
            : "STAFF_DISABLED",
      }
    );

    return {
      ok: false,
      status: 403,
      error:
        !staff
          ? "STAFF_ACCESS_REQUIRED"
          : "STAFF_ACCOUNT_DISABLED",
    };
  }

  const roles =
    Array.isArray(
      staff.roles
    )
      ? staff.roles
          .map(
            (role) =>
              String(
                role || ""
              )
                .trim()
                .toLowerCase()
          )
          .filter(Boolean)
      : [];

  const normalizedRequiredRole =
    String(
      requiredRole || ""
    )
      .trim()
      .toLowerCase();

  if (
    normalizedRequiredRole &&
    !roles.includes(
      normalizedRequiredRole
    )
  ) {
    console.warn(
      "[AUTODEAR][ADMIN][ROLE_DENIED]",
      {
        authUserId,
        requiredRole:
          normalizedRequiredRole,
        roles,
      }
    );

    return {
      ok: false,
      status: 403,
      error:
        "STAFF_ROLE_REQUIRED",
    };
  }

  return {
    ok: true,
    status: 200,

    actor: {
      authUserId,
      email:
        String(
          staff.email ||
          authUser?.email ||
          ""
        ).trim(),
      roles,
    },
  };
}


/*
 * Безопасная read-only проверка служебной сессии.
 *
 * Нужна прежде чем подключать реальные операции
 * блокировки объявлений и аккаунтов.
 */
app.get(
  "/api/admin/me",
  async (req, res) => {
    try {
      const access =
        await resolveStaffAccess(
          req,
          "admin"
        );

      if (!access.ok) {
        return res
          .status(
            access.status || 403
          )
          .json({
            ok: false,
            error:
              access.error ||
              "STAFF_ACCESS_DENIED",
          });
      }

      return res.json({
        ok: true,

        staff: {
          authUserId:
            access.actor.authUserId,

          email:
            access.actor.email,

          roles:
            access.actor.roles,
        },
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][ADMIN][ME_ERROR]",
        {
          message:
            error?.message ||
            String(error),
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "ADMIN_SESSION_CHECK_FAILED",
        });
    }
  }
);

// DIRECTOR_FINANCE_SERVER_V1

function directorFinanceStart(period) {
  const now = new Date();

  if (period === "today") {
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    );
  }

  if (period === "month") {
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      1
    );
  }

  if (period === "year") {
    return new Date(
      now.getFullYear(),
      0,
      1
    );
  }

  return null;
}

function buildDirectorFinanceSummary(
  events,
  period
) {
  const start =
    directorFinanceStart(period);

  const rows =
    events.filter(
      (event) =>
        !start ||
        new Date(event.createdAt) >= start
    );

  const sourceTotals = {
    listings: 0,
    promotion: 0,
    subscriptions: 0,
    commissions: 0,
    vehicleReports: 0,
    ads: 0,
  };

  let refunds = 0;

  for (const event of rows) {
    if (event.source === "refunds") {
      refunds += event.amountRub;
    } else if (
      Object.prototype.hasOwnProperty.call(
        sourceTotals,
        event.source
      )
    ) {
      sourceTotals[event.source] +=
        event.amountRub;
    }
  }

  const grossRevenue =
    Object.values(sourceTotals).reduce(
      (sum, value) =>
        sum + value,
      0
    );

  return {
    grossRevenue,
    refunds,
    netRevenue:
      grossRevenue - refunds,
    sourceTotals,

    businessRevenue:
      rows.reduce(
        (sum, event) =>
          event.walletType ===
          "business"
            ? sum +
              (
                event.source ===
                "refunds"
                  ? -event.amountRub
                  : event.amountRub
              )
            : sum,
        0
      ),

    eventCount:
      rows.length,
  };
}

app.get(
  "/api/director/finance",
  async (req, res) => {
    try {
      await requireBusinessListingBillingDirectorUser(
        req
      );

      if (!supabase) {
        return res
          .status(500)
          .json({
            ok: false,
            error:
              "SUPABASE_NOT_CONFIGURED",
          });
      }

      const [
        walletResult,
        adsResult,
        vehicleResult,
        ckassaResult,
      ] =
        await Promise.all([
          supabase
            .from(
              "wallet_transactions"
            )
            .select(
              "id,owner_id,type,title,amount,created_at,wallet_type"
            )
            .order(
              "created_at",
              {
                ascending: false,
              }
            )
            .limit(5000),

          supabase
            .from(
              "ads_wallet_transactions"
            )
            .select(
              "id,owner_id,type,status,amount_kopecks,description,created_at"
            )
            .order(
              "created_at",
              {
                ascending: false,
              }
            )
            .limit(5000),

          supabase
            .from(
              "vehicle_report_orders"
            )
            .select(
              "id,user_id,report_type,total_price_kopecks,status,created_at,paid_at,credited_at"
            )
            .order(
              "created_at",
              {
                ascending: false,
              }
            )
            .limit(5000),

          supabase
            .from(
              "ckassa_payments"
            )
            .select(
              "id,purpose,target_id,wallet_type,amount_kopecks,status,provider_state,created_at,paid_at"
            )
            .order(
              "created_at",
              {
                ascending: false,
              }
            )
            .limit(5000),
        ]);

      const queryError =
        walletResult.error ||
        adsResult.error ||
        vehicleResult.error ||
        ckassaResult.error;

      if (queryError) {
        console.error(
          "[AUTODEAR][DIRECTOR][FINANCE_QUERY_ERROR]",
          {
            code:
              queryError.code ||
              null,
            message:
              queryError.message ||
              null,
          }
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "DIRECTOR_FINANCE_QUERY_FAILED",
          });
      }

      const walletRows =
        walletResult.data || [];

      const adsRows =
        adsResult.data || [];

      const vehicleRows =
        vehicleResult.data || [];

      const ckassaRows =
        ckassaResult.data || [];

      const revenueTypes =
        new Set([
          "listing_payment",
          "promotion_payment",
          "subscription_payment",
          "commission_payment",
        ]);

      const events = [];

      for (const row of walletRows) {
        const type =
          String(
            row?.type || ""
          ).trim();

        if (
          revenueTypes.has(type) &&
          Number(row?.amount) < 0
        ) {
          events.push({
            id:
              `wallet:${row.id}`,

            source:
              type ===
              "listing_payment"
                ? "listings"
                : type ===
                    "promotion_payment"
                  ? "promotion"
                  : type ===
                      "subscription_payment"
                    ? "subscriptions"
                    : "commissions",

            type,

            amountRub:
              Math.abs(
                Number(
                  row.amount
                )
              ),

            createdAt:
              row.created_at,

            ownerId:
              row.owner_id ||
              null,

            walletType:
              row.wallet_type ||
              null,

            title:
              row.title ||
              type,
          });
        }

        if (
          type === "refund" &&
          Number(row?.amount) > 0
        ) {
          events.push({
            id:
              `refund:${row.id}`,

            source:
              "refunds",

            type,

            amountRub:
              Number(
                row.amount
              ),

            createdAt:
              row.created_at,

            ownerId:
              row.owner_id ||
              null,

            walletType:
              row.wallet_type ||
              null,

            title:
              row.title ||
              "Возврат",
          });
        }
      }

      /*
       * ads payment = пополнение
       * рекламного кошелька.
       *
       * Оно НЕ является доходом AUTODEAR.
       *
       * Доход появляется только при
       * фактическом подтверждённом
       * списании рекламных средств.
       */
      for (const row of adsRows) {
        const type =
          String(
            row?.type || ""
          )
            .trim()
            .toLowerCase();

        const status =
          String(
            row?.status || ""
          )
            .trim()
            .toLowerCase();

        const amount =
          Number(
            row?.amount_kopecks
          );

        if (
          status ===
            "confirmed" &&
          type !== "payment" &&
          Number.isFinite(
            amount
          ) &&
          amount < 0
        ) {
          events.push({
            id:
              `ads:${row.id}`,

            source:
              "ads",

            type,

            amountRub:
              Math.abs(
                amount
              ) / 100,

            createdAt:
              row.created_at,

            ownerId:
              row.owner_id ||
              null,

            walletType:
              "ads",

            title:
              row.description ||
              "Реклама",
          });
        }
      }

      /*
       * Проверка автомобиля
       * считается доходом только
       * после фактического зачисления.
       */
      for (
        const row of vehicleRows
      ) {
        const status =
          String(
            row?.status || ""
          )
            .trim()
            .toLowerCase();

        const amount =
          Number(
            row?.total_price_kopecks
          );

        const credited =
          Boolean(
            row?.credited_at
          ) ||
          status ===
            "credited" ||
          status ===
            "completed";

        if (
          !credited ||
          !Number.isFinite(
            amount
          ) ||
          amount <= 0
        ) {
          continue;
        }

        events.push({
          id:
            `vehicle-report:${row.id}`,

          source:
            "vehicleReports",

          type:
            "vehicle_report_package",

          amountRub:
            amount / 100,

          createdAt:
            row.credited_at ||
            row.paid_at ||
            row.created_at,

          ownerId:
            row.user_id ||
            null,

          walletType:
            "vehicle_report",

          title:
            `Проверка автомобиля — ${
              row.report_type ||
              "отчёт"
            }`,
        });
      }

      const monthly =
        new Map();

      for (
        const event of events
      ) {
        if (
          event.source ===
          "refunds"
        ) {
          continue;
        }

        const date =
          new Date(
            event.createdAt
          );

        if (
          Number.isNaN(
            date.getTime()
          )
        ) {
          continue;
        }

        const key =
          `${date.getFullYear()}-${String(
            date.getMonth() + 1
          ).padStart(2, "0")}`;

        monthly.set(
          key,
          (monthly.get(key) ||
            0) +
            event.amountRub
        );
      }

      const monthlyDynamics =
        Array.from(
          monthly.entries()
        )
          .sort(
            (a, b) =>
              a[0].localeCompare(
                b[0]
              )
          )
          .slice(-12)
          .map(
            ([
              month,
              amountRub,
            ]) => ({
              month,
              amountRub,
            })
          );

      const recentEvents =
        [...events]
          .sort(
            (a, b) =>
              new Date(
                b.createdAt
              ).getTime() -
              new Date(
                a.createdAt
              ).getTime()
          )
          .slice(0, 30);

      const walletTopupsRub =
        walletRows
          .filter(
            (row) =>
              String(
                row?.type || ""
              )
                .trim()
                .toLowerCase() ===
              "topup"
          )
          .reduce(
            (sum, row) =>
              sum +
              Math.max(
                0,
                Number(
                  row?.amount ||
                    0
                )
              ),
            0
          );

      const adsWalletTopupsRub =
        adsRows
          .filter(
            (row) =>
              String(
                row?.type || ""
              )
                .trim()
                .toLowerCase() ===
              "payment" &&
              String(
                row?.status || ""
              )
                .trim()
                .toLowerCase() ===
              "confirmed"
          )
          .reduce(
            (sum, row) =>
              sum +
              Math.max(
                0,
                Number(
                  row?.amount_kopecks ||
                    0
                )
              ) /
                100,
            0
          );

      const pendingVehicleRows =
        vehicleRows.filter(
          (row) => {
            const status =
              String(
                row?.status ||
                  ""
              )
                .trim()
                .toLowerCase();

            return !(
              Boolean(
                row?.credited_at
              ) ||
              status ===
                "credited" ||
              status ===
                "completed"
            );
          }
        );

      const pendingPayments =
        ckassaRows
          .filter(
            (row) =>
              String(
                row?.status ||
                  ""
              )
                .trim()
                .toLowerCase() ===
              "pending"
          )
          .map(
            (row) => ({
              id:
                row.id,

              purpose:
                row.purpose ||
                null,

              targetId:
                row.target_id ||
                null,

              walletType:
                row.wallet_type ||
                null,

              amountRub:
                Number(
                  row.amount_kopecks ||
                    0
                ) / 100,

              status:
                row.status ||
                null,

              providerState:
                row.provider_state ||
                null,

              createdAt:
                row.created_at ||
                null,

              paidAt:
                row.paid_at ||
                null,
            })
          );

      return res.json({
        ok: true,

        policy: {
          walletTopupsAreNotRevenue:
            true,

          adsWalletTopupsAreNotRevenue:
            true,

          pendingPaymentsAreNotRevenue:
            true,

          refundsAreNegativeAdjustments:
            true,

          vehicleReportsCountAfterCredit:
            true,
        },

        periods: {
          today:
            buildDirectorFinanceSummary(
              events,
              "today"
            ),

          month:
            buildDirectorFinanceSummary(
              events,
              "month"
            ),

          year:
            buildDirectorFinanceSummary(
              events,
              "year"
            ),

          allTime:
            buildDirectorFinanceSummary(
              events,
              "all"
            ),
        },

        exclusions: {
          walletTopupsRub,

          adsWalletTopupsRub,

          pendingVehicleReports: {
            count:
              pendingVehicleRows.length,

            totalRub:
              pendingVehicleRows.reduce(
                (
                  sum,
                  row
                ) =>
                  sum +
                  Math.max(
                    0,
                    Number(
                      row?.total_price_kopecks ||
                        0
                    )
                  ) /
                    100,
                0
              ),
          },

          pendingCkassaPayments:
            pendingPayments,
        },

        monthlyDynamics,

        recentEvents,

        meta: {
          generatedAt:
            new Date().toISOString(),

          walletRows:
            walletRows.length,

          adsWalletRows:
            adsRows.length,

          vehicleOrderRows:
            vehicleRows.length,

          ckassaRows:
            ckassaRows.length,
        },
      });
    } catch (error) {
      const statusCode =
        Number(
          error?.statusCode
        ) >= 400
          ? Number(
              error.statusCode
            )
          : 500;

      console.error(
        "[AUTODEAR][DIRECTOR][FINANCE_ERROR]",
        {
          statusCode,

          message:
            error?.message ||
            String(error),
        }
      );

      return res
        .status(statusCode)
        .json({
          ok: false,

          error:
            error?.message ||
            "DIRECTOR_FINANCE_FAILED",
        });
    }
  }
);

// ADMIN_LISTING_MODERATION_V1

const ADMIN_LISTING_ACTIONS = {
  request_changes: {
    status: "action_required",
    moderationAction:
      "request_changes",
    title:
      "Объявление требует исправления",
  },

  block: {
    status: "rejected",
    moderationAction:
      "blocked",
    title:
      "Объявление заблокировано",
  },

  remove: {
    status: "archive",
    moderationAction:
      "removed",
    title:
      "Объявление снято с публикации",
  },
};

const ADMIN_LISTING_REASON_CODES =
  new Set([
    "fraud_suspicion",
    "false_information",
    "duplicate",
    "wrong_category",
    "prohibited",
    "incorrect_price",
    "rules_violation",
    "other",
  ]);


function adminModerationUuidOrNull(
  value
) {
  const normalized =
    String(
      value || ""
    ).trim();

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      normalized
    )
  ) {
    return null;
  }

  return normalized;
}


async function resolveAdminListingOwner(
  ownerId
) {
  const normalizedOwnerId =
    String(
      ownerId || ""
    ).trim();

  if (!normalizedOwnerId) {
    return {
      ownerId: "",
      authUserId: null,
      email: "",
    };
  }

  const ownerUuid =
    adminModerationUuidOrNull(
      normalizedOwnerId
    );

  if (
    !ownerUuid ||
    !supabase
  ) {
    return {
      ownerId:
        normalizedOwnerId,
      authUserId:
        ownerUuid,
      email: "",
    };
  }

  try {
    const {
      data: profile,
      error,
    } =
      await supabase
        .from("profiles")
        .select(
          "id,auth_user_id,email"
        )
        .or(
          [
            `auth_user_id.eq.${ownerUuid}`,
            `id.eq.${ownerUuid}`,
          ].join(",")
        )
        .limit(1)
        .maybeSingle();

    if (error) {
      console.warn(
        "[AUTODEAR][ADMIN][LISTING_OWNER_PROFILE_LOOKUP]",
        {
          ownerId:
            normalizedOwnerId,
          code:
            error.code || null,
          message:
            error.message || null,
        }
      );
    }

    return {
      ownerId:
        normalizedOwnerId,

      authUserId:
        adminModerationUuidOrNull(
          profile?.auth_user_id
        ) ||
        ownerUuid,

      email:
        String(
          profile?.email || ""
        ).trim(),
    };
  } catch (error) {
    console.warn(
      "[AUTODEAR][ADMIN][LISTING_OWNER_PROFILE_FATAL]",
      {
        ownerId:
          normalizedOwnerId,
        message:
          error?.message ||
          String(error),
      }
    );

    return {
      ownerId:
        normalizedOwnerId,
      authUserId:
        ownerUuid,
      email: "",
    };
  }
}


async function sendAdminListingModerationPush({
  ownerAuthUserId,
  ownerEmail,
  listingId,
  title,
  body,
}) {
  const authId =
    String(
      ownerAuthUserId || ""
    ).trim();

  const email =
    String(
      ownerEmail || ""
    )
      .trim()
      .toLowerCase();

  if (
    !supabase ||
    (!authId && !email)
  ) {
    return {
      ok: true,
      sent: 0,
      reason:
        "RECIPIENT_NOT_RESOLVED",
    };
  }

  let query =
    supabase
      .from(
        "device_push_tokens"
      )
      .select(
        [
          "expo_push_token",
          "user_id",
          "user_email",
        ].join(",")
      )
      .eq(
        "is_active",
        true
      );

  if (
    authId &&
    email
  ) {
    query =
      query.or(
        `user_id.eq.${authId},user_email.eq.${email}`
      );
  } else if (authId) {
    query =
      query.eq(
        "user_id",
        authId
      );
  } else {
    query =
      query.eq(
        "user_email",
        email
      );
  }

  const {
    data: rows,
    error,
  } =
    await query;

  if (error) {
    throw error;
  }

  const tokens =
    Array.from(
      new Set(
        (
          Array.isArray(rows)
            ? rows
            : []
        )
          .map(
            (row) =>
              String(
                row?.expo_push_token ||
                ""
              ).trim()
          )
          .filter(Boolean)
      )
    );

  if (!tokens.length) {
    return {
      ok: true,
      sent: 0,
      reason:
        "NO_PUSH_TOKENS",
    };
  }

  return sendAutodearExpoPush({
    tokens,

    title,

    body,

    data: {
      recipient_role:
        "user",

      type:
        "listing_moderation",

      eventType:
        "listing_moderation",

      category:
        "listing",

      listingId,

      relatedType:
        "listing",

      relatedId:
        listingId,

      route:
        `/listing/${encodeURIComponent(
          listingId
        )}`,
    },
  });
}




/*
 * ADMIN_REVIEW_COMPLAINT_DECISION_V1
 *
 * Администратор принимает решение по жалобе
 * на опубликованный отзыв.
 *
 * ВАЖНО:
 * - доступ только через server-side admin access;
 * - клиент не меняет reviews напрямую;
 * - target_id отзыва берём из самой жалобы;
 * - service-role используется только на сервере;
 * - RLS НЕ изменяется.
 *
 * keep:
 *   review.status    = published
 *   complaint.status = rejected
 *
 * remove:
 *   review.status    = rejected
 *   complaint.status = resolved
 */
app.patch(
  "/api/admin/moderation/complaints/:complaintId/review-decision",
  async (req, res) => {
    const access =
      await resolveStaffAccess(
        req,
        "admin"
      );

    if (!access.ok) {
      return res
        .status(
          access.status || 403
        )
        .json({
          ok: false,
          error:
            access.error ||
            "STAFF_ACCESS_DENIED",
        });
    }

    if (!supabaseServiceRole) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            "STAFF_SERVICE_ROLE_NOT_CONFIGURED",
        });
    }

    const complaintId =
      String(
        req.params?.complaintId ||
          ""
      ).trim();

    if (
      !adminModerationUuidOrNull(
        complaintId
      )
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "COMPLAINT_ID_INVALID",
        });
    }

    const decision =
      String(
        req.body?.decision ||
          ""
      )
        .trim()
        .toLowerCase();

    if (
      ![
        "keep",
        "remove",
      ].includes(decision)
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "REVIEW_DECISION_INVALID",
        });
    }

    const nextReviewStatus =
      decision === "remove"
        ? "rejected"
        : "published";

    const nextComplaintStatus =
      decision === "remove"
        ? "resolved"
        : "rejected";

    try {
      /*
       * Сначала читаем саму жалобу.
       * Клиент НЕ передаёт reviewId — сервер
       * самостоятельно получает его из target_id.
       */
      const {
        data: complaint,
        error: complaintError,
      } =
        await supabaseServiceRole
          .from("complaints")
          .select(
            [
              "id",
              "target_type",
              "target_id",
              "status",
            ].join(",")
          )
          .eq(
            "id",
            complaintId
          )
          .maybeSingle();

      if (complaintError) {
        throw complaintError;
      }

      if (!complaint) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "COMPLAINT_NOT_FOUND",
          });
      }

      const targetType =
        String(
          complaint.target_type ||
            ""
        )
          .trim()
          .toLowerCase();

      if (targetType !== "review") {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "COMPLAINT_TARGET_NOT_REVIEW",
          });
      }

      const reviewId =
        String(
          complaint.target_id ||
            ""
        ).trim();

      if (
        !adminModerationUuidOrNull(
          reviewId
        )
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "REVIEW_ID_INVALID",
          });
      }

      /*
       * Получаем исходное состояние отзыва.
       * Это нужно также для безопасного rollback,
       * если обновление жалобы не пройдёт.
       */
      const {
        data: review,
        error: reviewError,
      } =
        await supabaseServiceRole
          .from("reviews")
          .select(
            "id,status"
          )
          .eq(
            "id",
            reviewId
          )
          .maybeSingle();

      if (reviewError) {
        throw reviewError;
      }

      if (!review) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "REVIEW_NOT_FOUND",
          });
      }

      const currentReviewStatus =
        String(
          review.status ||
            ""
        ).trim();

      const currentComplaintStatus =
        String(
          complaint.status ||
            ""
        ).trim();

      /*
       * Повторное нажатие должно быть безопасным.
       */
      if (
        currentReviewStatus ===
          nextReviewStatus &&
        currentComplaintStatus ===
          nextComplaintStatus
      ) {
        return res.json({
          ok: true,
          idempotent: true,
          decision,
          review: {
            id: reviewId,
            status:
              nextReviewStatus,
          },
          complaint: {
            id: complaintId,
            status:
              nextComplaintStatus,
          },
        });
      }

      /*
       * Закрытую жалобу не переигрываем другим решением.
       */
      if (
        currentComplaintStatus &&
        ![
          "new",
          "in_progress",
        ].includes(
          currentComplaintStatus
        )
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "REVIEW_COMPLAINT_ALREADY_CLOSED",
            status:
              currentComplaintStatus,
          });
      }

      let reviewChanged = false;

      /*
       * 1. Меняем отзыв.
       */
      if (
        currentReviewStatus !==
        nextReviewStatus
      ) {
        const {
          error: updateReviewError,
        } =
          await supabaseServiceRole
            .from("reviews")
            .update({
              status:
                nextReviewStatus,
              updated_at:
                new Date().toISOString(),
            })
            .eq(
              "id",
              reviewId
            );

        if (updateReviewError) {
          throw updateReviewError;
        }

        reviewChanged = true;
      }

      /*
       * 2. Закрываем жалобу.
       */
      if (
        currentComplaintStatus !==
        nextComplaintStatus
      ) {
        const {
          error: updateComplaintError,
        } =
          await supabaseServiceRole
            .from("complaints")
            .update({
              status:
                nextComplaintStatus,
            })
            .eq(
              "id",
              complaintId
            );

        if (updateComplaintError) {
          /*
           * Если отзыв уже поменяли, пытаемся
           * вернуть его исходный статус.
           */
          if (reviewChanged) {
            const {
              error: rollbackError,
            } =
              await supabaseServiceRole
                .from("reviews")
                .update({
                  status:
                    currentReviewStatus,
                  updated_at:
                    new Date().toISOString(),
                })
                .eq(
                  "id",
                  reviewId
                );

            if (rollbackError) {
              console.error(
                "[AUTODEAR][ADMIN_REVIEW_DECISION][ROLLBACK_ERROR]",
                rollbackError
              );
            }
          }

          throw updateComplaintError;
        }
      }

      console.log(
        "[AUTODEAR][ADMIN_REVIEW_DECISION]",
        JSON.stringify({
          complaintId,
          reviewId,
          decision,
          reviewStatus:
            nextReviewStatus,
          complaintStatus:
            nextComplaintStatus,
        })
      );

      return res.json({
        ok: true,
        idempotent: false,
        decision,
        review: {
          id: reviewId,
          status:
            nextReviewStatus,
        },
        complaint: {
          id: complaintId,
          status:
            nextComplaintStatus,
        },
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][ADMIN_REVIEW_DECISION][FATAL]",
        error
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            error?.message ||
            "ADMIN_REVIEW_DECISION_FAILED",
        });
    }
  }
);

// ADMIN_COMPLAINT_EVIDENCE_V1
//
// Фото жалобы лежат в приватном Storage.
// Администратор получает только временные signed URL
// после реальной server-side проверки staff access.

app.get(
  "/api/admin/moderation/complaints/:complaintId/attachments",
  async (req, res) => {
    const access =
      await resolveStaffAccess(
        req,
        "admin"
      );

    if (!access.ok) {
      return res
        .status(
          access.status || 403
        )
        .json({
          ok: false,
          error:
            access.error ||
            "STAFF_ACCESS_DENIED",
        });
    }

    if (!supabaseServiceRole) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            "STAFF_SERVICE_ROLE_NOT_CONFIGURED",
        });
    }

    const complaintId =
      String(
        req.params?.complaintId ||
          ""
      ).trim();

    if (
      !adminModerationUuidOrNull(
        complaintId
      )
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "COMPLAINT_ID_INVALID",
        });
    }

    try {
      const {
        data: rows,
        error: rowsError,
      } =
        await supabaseServiceRole
          .from(
            "complaint_attachments"
          )
          .select(
            [
              "id",
              "complaint_id",
              "storage_bucket",
              "storage_path",
              "mime_type",
              "file_size_bytes",
              "created_at",
            ].join(",")
          )
          .eq(
            "complaint_id",
            complaintId
          )
          .order(
            "created_at",
            {
              ascending: true,
            }
          );

      if (rowsError) {
        console.error(
          "[AUTODEAR][ADMIN][COMPLAINT_ATTACHMENTS_LOAD_FAILED]",
          {
            complaintId,
            message:
              rowsError.message ||
              null,
          }
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "COMPLAINT_ATTACHMENTS_LOAD_FAILED",
          });
      }

      const attachments = [];

      for (
        const row of
        Array.isArray(rows)
          ? rows
          : []
      ) {
        const bucket =
          String(
            row?.storage_bucket ||
              "complaint-attachments"
          ).trim();

        const storagePath =
          String(
            row?.storage_path ||
              ""
          ).trim();

        if (!storagePath) {
          continue;
        }

        const {
          data: signed,
          error: signedError,
        } =
          await supabaseServiceRole
            .storage
            .from(bucket)
            .createSignedUrl(
              storagePath,
              10 * 60
            );

        if (
          signedError ||
          !signed?.signedUrl
        ) {
          console.warn(
            "[AUTODEAR][ADMIN][COMPLAINT_ATTACHMENT_SIGN_FAILED]",
            {
              complaintId,
              attachmentId:
                row?.id || null,
              bucket,
              storagePath,
              message:
                signedError
                  ?.message ||
                null,
            }
          );

          continue;
        }

        attachments.push({
          id:
            row.id,

          complaintId:
            row.complaint_id,

          mimeType:
            row.mime_type ||
            null,

          fileSizeBytes:
            row.file_size_bytes ||
            null,

          createdAt:
            row.created_at ||
            null,

          url:
            signed.signedUrl,
        });
      }

      return res.json({
        ok: true,
        attachments,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][ADMIN][COMPLAINT_ATTACHMENTS_FATAL]",
        {
          complaintId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "COMPLAINT_ATTACHMENTS_FATAL",
        });
    }
  }
);


// ADMIN_ACCOUNT_MODERATION_V1
//
// Реальная блокировка аккаунта выполняется только сервером.
// Клиентский roleSwitcher не является источником полномочий.
//
// ACCOUNT_BLOCK_GATE_V2
//
// Источник истины блокировки:
// public.profiles.account_status.
//
// Supabase Auth НЕ блокируем через ban_duration:
// пользователь должен иметь возможность корректно войти,
// получить статус модерации и увидеть полноэкранное
// уведомление AUTODEAR с причиной, сроком и кнопкой выхода.
//
// Бессрочная блокировка AUTODEAR:
// account_status = blocked + blocked_until = null.

const ADMIN_ACCOUNT_BLOCK_DURATIONS = {
  "24h": {
    banDuration: "24h",
    milliseconds:
      24 * 60 * 60 * 1000,
  },

  "7d": {
    banDuration: "168h",
    milliseconds:
      7 * 24 * 60 * 60 * 1000,
  },

  "30d": {
    banDuration: "720h",
    milliseconds:
      30 * 24 * 60 * 60 * 1000,
  },

  permanent: {
    banDuration: "876000h",
    milliseconds: null,
  },
};


const ADMIN_ACCOUNT_REASON_CODES =
  new Set([
    "fraud_suspicion",
    "spam",
    "threats_or_abuse",
    "suspicious_activity",
    "rules_violation",
    "other",

    // Разблокировка.
    "review_completed",
    "appeal_accepted",
    "moderation_mistake",
  ]);


async function resolveAdminAccountProfile(
  targetId
) {
  const targetUuid =
    adminModerationUuidOrNull(
      targetId
    );

  if (!targetUuid) {
    return {
      profile: null,
      error:
        "ACCOUNT_ID_INVALID",
    };
  }

  if (!supabaseServiceRole) {
    return {
      profile: null,
      error:
        "STAFF_SERVICE_ROLE_NOT_CONFIGURED",
    };
  }

  const selectFields = [
    "id",
    "auth_user_id",
    "name",
    "email",
    "role",
    "account_status",
    "moderation_reason",
    "blocked_at",
    "blocked_until",
    "blocked_by_auth_user_id",
    "moderation_updated_at",
  ].join(",");

  let {
    data: profile,
    error,
  } =
    await supabaseServiceRole
      .from("profiles")
      .select(selectFields)
      .eq(
        "auth_user_id",
        targetUuid
      )
      .limit(1)
      .maybeSingle();

  if (error) {
    return {
      profile: null,
      error:
        "ACCOUNT_PROFILE_LOAD_FAILED",
      details:
        error.message || null,
    };
  }

  if (!profile) {
    const result =
      await supabaseServiceRole
        .from("profiles")
        .select(selectFields)
        .eq(
          "id",
          targetUuid
        )
        .limit(1)
        .maybeSingle();

    profile =
      result.data || null;

    error =
      result.error || null;

    if (error) {
      return {
        profile: null,
        error:
          "ACCOUNT_PROFILE_LOAD_FAILED",
        details:
          error.message || null,
      };
    }
  }

  if (!profile) {
    return {
      profile: null,
      error:
        "ACCOUNT_PROFILE_NOT_FOUND",
    };
  }

  const authUserId =
    adminModerationUuidOrNull(
      profile.auth_user_id
    );

  if (!authUserId) {
    return {
      profile: null,
      error:
        "ACCOUNT_AUTH_USER_NOT_RESOLVED",
    };
  }

  return {
    profile: {
      ...profile,
      auth_user_id:
        authUserId,
    },
    error: null,
  };
}


// ACCOUNT_MODERATION_STATUS_V1
//
// Обычный авторизованный пользователь может узнать только
// собственный статус модерации.
//
// Этот endpoint используется:
// - сразу после успешного входа;
// - после восстановления сессии;
// - при возврате приложения из background.
//
// Временная блокировка автоматически снимается после срока.

app.get(
  "/api/account/moderation-status",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(
        req
      );

    const authUserId =
      adminModerationUuidOrNull(
        authResult?.user?.id
      );

    if (!authUserId) {
      return res
        .status(401)
        .json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
    }

    if (!supabaseServiceRole) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            "STAFF_SERVICE_ROLE_NOT_CONFIGURED",
        });
    }

    try {
      const selectFields = [
        "id",
        "auth_user_id",
        "account_status",
        "moderation_reason",
        "blocked_at",
        "blocked_until",
        "moderation_updated_at",
      ].join(",");

      const {
        data: profile,
        error: profileError,
      } =
        await supabaseServiceRole
          .from("profiles")
          .select(selectFields)
          .eq(
            "auth_user_id",
            authUserId
          )
          .limit(1)
          .maybeSingle();

      if (profileError) {
        console.error(
          "[AUTODEAR][ACCOUNT][MODERATION_STATUS_LOAD_FAILED]",
          {
            authUserId,
            message:
              profileError.message ||
              null,
          }
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "ACCOUNT_MODERATION_STATUS_LOAD_FAILED",
          });
      }

      /*
       * Старые аккаунты без строки profiles
       * не считаем заблокированными.
       */
      if (!profile) {
        return res.json({
          ok: true,

          account: {
            status:
              "active",

            moderationReason:
              "",

            blockedAt:
              null,

            blockedUntil:
              null,

            expired:
              false,
          },
        });
      }

      const status =
        String(
          profile.account_status ||
            "active"
        )
          .trim()
          .toLowerCase();

      const blockedUntil =
        profile.blocked_until ||
        null;

      const blockedUntilMs =
        blockedUntil
          ? new Date(
              blockedUntil
            ).getTime()
          : NaN;

      const expired =
        status === "blocked" &&
        Boolean(blockedUntil) &&
        Number.isFinite(
          blockedUntilMs
        ) &&
        blockedUntilMs <=
          Date.now();

      /*
       * Временный срок закончился.
       * Снимаем блокировку автоматически.
       */
      if (expired) {
        const nowIso =
          new Date()
            .toISOString();

        const {
          data: restored,
          error: restoreError,
        } =
          await supabaseServiceRole
            .from("profiles")
            .update({
              account_status:
                "active",

              moderation_reason:
                null,

              blocked_at:
                null,

              blocked_until:
                null,

              blocked_by_auth_user_id:
                null,

              moderation_updated_at:
                nowIso,
            })
            .eq(
              "id",
              profile.id
            )
            .select(
              selectFields
            )
            .single();

        if (restoreError) {
          console.error(
            "[AUTODEAR][ACCOUNT][AUTO_UNBLOCK_FAILED]",
            {
              authUserId,
              message:
                restoreError.message ||
                null,
            }
          );

          /*
           * При ошибке снятия не разрешаем обходить
           * действующий blocked state.
           */
          return res.json({
            ok: true,

            account: {
              status:
                "blocked",

              moderationReason:
                profile
                  .moderation_reason ||
                "",

              blockedAt:
                profile.blocked_at ||
                null,

              blockedUntil,

              expired:
                true,
            },
          });
        }

        console.log(
          "[AUTODEAR][ACCOUNT][AUTO_UNBLOCKED]",
          {
            authUserId,
            profileId:
              profile.id,
            expiredAt:
              blockedUntil,
          }
        );

        return res.json({
          ok: true,

          account: {
            status:
              restored
                ?.account_status ||
              "active",

            moderationReason:
              "",

            blockedAt:
              null,

            blockedUntil:
              null,

            expired:
              true,
          },
        });
      }

      return res.json({
        ok: true,

        account: {
          status,

          moderationReason:
            profile
              .moderation_reason ||
            "",

          blockedAt:
            profile.blocked_at ||
            null,

          blockedUntil,

          expired:
            false,
        },
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][ACCOUNT][MODERATION_STATUS_FATAL]",
        {
          authUserId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "ACCOUNT_MODERATION_STATUS_FATAL",
        });
    }
  }
);


app.get(
  "/api/admin/moderation/accounts/:targetId",
  async (req, res) => {
    const access =
      await resolveStaffAccess(
        req,
        "admin"
      );

    if (!access.ok) {
      return res
        .status(
          access.status || 403
        )
        .json({
          ok: false,
          error:
            access.error ||
            "STAFF_ACCESS_DENIED",
        });
    }

    const targetId =
      String(
        req.params?.targetId ||
          ""
      ).trim();

    const resolved =
      await resolveAdminAccountProfile(
        targetId
      );

    if (!resolved.profile) {
      const notFound =
        resolved.error ===
        "ACCOUNT_PROFILE_NOT_FOUND";

      return res
        .status(
          notFound
            ? 404
            : 400
        )
        .json({
          ok: false,
          error:
            resolved.error ||
            "ACCOUNT_NOT_RESOLVED",
        });
    }

    const profile =
      resolved.profile;

    /*
     * LEGACY_AUTH_BAN_RELEASE_ON_ADMIN_READ_V1
     *
     * До ACCOUNT_BLOCK_GATE_V2 часть заблокированных
     * пользователей могла иметь Supabase Auth ban.
     *
     * При открытии такого аккаунта администратором
     * снимаем старый Auth-ban в фоне, сохраняя
     * profiles.account_status = blocked.
     */
    if (
      String(
        profile.account_status ||
          ""
      ).toLowerCase() ===
      "blocked"
    ) {
      void supabaseServiceRole
        .auth
        .admin
        .updateUserById(
          profile.auth_user_id,
          {
            ban_duration:
              "none",
          }
        )
        .then(
          ({ error }) => {
            if (error) {
              console.warn(
                "[AUTODEAR][ADMIN][LEGACY_AUTH_BAN_READ_RELEASE_FAILED]",
                {
                  targetAuthUserId:
                    profile
                      .auth_user_id,
                  message:
                    error.message ||
                    null,
                }
              );
            }
          }
        )
        .catch(
          (error) => {
            console.warn(
              "[AUTODEAR][ADMIN][LEGACY_AUTH_BAN_READ_RELEASE_ERROR]",
              {
                targetAuthUserId:
                  profile
                    .auth_user_id,
                message:
                  error?.message ||
                  String(error),
              }
            );
          }
        );
    }

    return res.json({
      ok: true,

      account: {
        profileId:
          profile.id,

        authUserId:
          profile.auth_user_id,

        name:
          profile.name || "",

        email:
          profile.email || "",

        role:
          profile.role || "user",

        status:
          profile.account_status ||
          "active",

        moderationReason:
          profile.moderation_reason ||
          "",

        blockedAt:
          profile.blocked_at ||
          null,

        blockedUntil:
          profile.blocked_until ||
          null,
      },
    });
  }
);


app.post(
  "/api/admin/moderation/accounts/:targetId/action",
  async (req, res) => {
    const targetId =
      String(
        req.params?.targetId ||
          ""
      ).trim();

    const action =
      String(
        req.body?.action ||
          ""
      )
        .trim()
        .toLowerCase();

    const duration =
      String(
        req.body?.duration ||
          ""
      )
        .trim()
        .toLowerCase();

    const reasonCode =
      String(
        req.body?.reasonCode ||
          ""
      )
        .trim()
        .toLowerCase();

    const reasonText =
      String(
        req.body?.reasonText ||
          ""
      ).trim();

    const complaintId =
      String(
        req.body?.complaintId ||
          ""
      ).trim();

    if (
      action !== "block" &&
      action !== "unblock"
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "ADMIN_ACCOUNT_ACTION_INVALID",
        });
    }

    const durationConfig =
      action === "block"
        ? ADMIN_ACCOUNT_BLOCK_DURATIONS[
            duration
          ]
        : null;

    if (
      action === "block" &&
      !durationConfig
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "ADMIN_ACCOUNT_DURATION_INVALID",
        });
    }

    if (
      !ADMIN_ACCOUNT_REASON_CODES
        .has(reasonCode)
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "MODERATION_REASON_CODE_INVALID",
        });
    }

    if (
      reasonText.length < 3 ||
      reasonText.length > 1000
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "MODERATION_REASON_REQUIRED",
        });
    }

    const access =
      await resolveStaffAccess(
        req,
        "admin"
      );

    if (!access.ok) {
      return res
        .status(
          access.status || 403
        )
        .json({
          ok: false,
          error:
            access.error ||
            "STAFF_ACCESS_DENIED",
        });
    }

    if (!supabaseServiceRole) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            "STAFF_SERVICE_ROLE_NOT_CONFIGURED",
        });
    }

    const actorAuthUserId =
      adminModerationUuidOrNull(
        access.actor
          ?.authUserId
      );

    if (!actorAuthUserId) {
      return res
        .status(403)
        .json({
          ok: false,
          error:
            "ADMIN_ACTOR_NOT_RESOLVED",
        });
    }

    const resolved =
      await resolveAdminAccountProfile(
        targetId
      );

    if (!resolved.profile) {
      const notFound =
        resolved.error ===
        "ACCOUNT_PROFILE_NOT_FOUND";

      return res
        .status(
          notFound
            ? 404
            : 400
        )
        .json({
          ok: false,
          error:
            resolved.error ||
            "ACCOUNT_NOT_RESOLVED",
        });
    }

    const profile =
      resolved.profile;

    const targetAuthUserId =
      profile.auth_user_id;

    if (
      targetAuthUserId ===
      actorAuthUserId
    ) {
      return res
        .status(409)
        .json({
          ok: false,
          error:
            "ADMIN_SELF_BLOCK_FORBIDDEN",
        });
    }

    const {
      data: targetStaff,
      error: targetStaffError,
    } =
      await supabaseServiceRole
        .from("staff_accounts")
        .select(
          "auth_user_id,is_active,roles"
        )
        .eq(
          "auth_user_id",
          targetAuthUserId
        )
        .eq(
          "is_active",
          true
        )
        .maybeSingle();

    if (targetStaffError) {
      console.error(
        "[AUTODEAR][ADMIN][ACCOUNT_STAFF_CHECK_FAILED]",
        {
          targetAuthUserId,
          message:
            targetStaffError.message ||
            null,
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "ACCOUNT_STAFF_CHECK_FAILED",
        });
    }

    if (targetStaff) {
      return res
        .status(409)
        .json({
          ok: false,
          error:
            "STAFF_ACCOUNT_BLOCK_FORBIDDEN",
        });
    }

    const now =
      new Date();

    const nowIso =
      now.toISOString();

    const blockedUntil =
      action === "block" &&
      durationConfig
        ?.milliseconds != null
        ? new Date(
            now.getTime() +
              durationConfig
                .milliseconds
          ).toISOString()
        : null;

    const nextProfileState =
      action === "block"
        ? {
            account_status:
              "blocked",

            moderation_reason:
              reasonText,

            blocked_at:
              nowIso,

            blocked_until:
              blockedUntil,

            blocked_by_auth_user_id:
              actorAuthUserId,

            moderation_updated_at:
              nowIso,
          }
        : {
            account_status:
              "active",

            moderation_reason:
              reasonText,

            blocked_at:
              null,

            blocked_until:
              null,

            blocked_by_auth_user_id:
              null,

            moderation_updated_at:
              nowIso,
          };

    const {
      data: updatedProfile,
      error: profileUpdateError,
    } =
      await supabaseServiceRole
        .from("profiles")
        .update(
          nextProfileState
        )
        .eq(
          "id",
          profile.id
        )
        .select(
          [
            "id",
            "auth_user_id",
            "name",
            "email",
            "role",
            "account_status",
            "moderation_reason",
            "blocked_at",
            "blocked_until",
            "blocked_by_auth_user_id",
            "moderation_updated_at",
          ].join(",")
        )
        .single();

    if (profileUpdateError) {
      console.error(
        "[AUTODEAR][ADMIN][ACCOUNT_PROFILE_UPDATE_FAILED]",
        {
          targetAuthUserId,
          action,
          message:
            profileUpdateError
              .message ||
            null,
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "ACCOUNT_PROFILE_UPDATE_FAILED",
        });
    }

    /*
     * ACCOUNT_AUTH_BAN_REMOVED_V2
     *
     * AUTODEAR блокирует доступ через profiles.account_status.
     * Supabase Auth должен оставаться доступным, иначе
     * пользователь не сможет войти и увидеть причину блокировки.
     *
     * Одновременно снимаем возможный legacy-ban от старой схемы.
     * Не ждём этот запрос, чтобы административное действие
     * не зависело от задержек Supabase Auth Admin API.
     */
    void supabaseServiceRole
      .auth
      .admin
      .updateUserById(
        targetAuthUserId,
        {
          ban_duration:
            "none",
        }
      )
      .then(
        ({ error }) => {
          if (error) {
            console.warn(
              "[AUTODEAR][ADMIN][LEGACY_AUTH_BAN_RELEASE_FAILED]",
              {
                targetAuthUserId,
                message:
                  error.message ||
                  null,
              }
            );
          }
        }
      )
      .catch(
        (error) => {
          console.warn(
            "[AUTODEAR][ADMIN][LEGACY_AUTH_BAN_RELEASE_ERROR]",
            {
              targetAuthUserId,
              message:
                error?.message ||
                String(error),
            }
          );
        }
      );

    const warnings = [];

    const {
      error: auditError,
    } =
      await supabaseServiceRole
        .from(
          "moderation_actions"
        )
        .insert({
          actor_auth_user_id:
            actorAuthUserId,

          actor_role:
            "admin",

          action_type:
            action === "block"
              ? "account_block"
              : "account_unblock",

          target_type:
            "account",

          target_id:
            targetAuthUserId,

          target_owner_auth_user_id:
            targetAuthUserId,

          reason_code:
            reasonCode,

          reason_text:
            reasonText,

          metadata: {
            complaintId:
              complaintId ||
              null,

            requestedTargetId:
              targetId,

            profileId:
              profile.id,

            duration:
              action === "block"
                ? duration
                : null,

            blockedUntil,
          },
        });

    if (auditError) {
      warnings.push(
        "AUDIT_LOG_FAILED"
      );

      console.error(
        "[AUTODEAR][ADMIN][ACCOUNT_AUDIT_FAILED]",
        {
          targetAuthUserId,
          action,
          message:
            auditError.message ||
            null,
        }
      );
    }

    console.log(
      "[AUTODEAR][ADMIN][ACCOUNT_MODERATED]",
      {
        targetAuthUserId,
        action,
        duration:
          action === "block"
            ? duration
            : null,
        actorAuthUserId,
        complaintId:
          complaintId || null,
      }
    );

    return res.json({
      ok: true,

      account: {
        profileId:
          updatedProfile.id,

        authUserId:
          targetAuthUserId,

        name:
          updatedProfile.name ||
          "",

        status:
          updatedProfile
            .account_status ||
          (
            action === "block"
              ? "blocked"
              : "active"
          ),

        moderationReason:
          updatedProfile
            .moderation_reason ||
          "",

        blockedAt:
          updatedProfile
            .blocked_at ||
          null,

        blockedUntil:
          updatedProfile
            .blocked_until ||
          null,

        authBannedUntil:
          null,
      },

      moderation: {
        action,

        duration:
          action === "block"
            ? duration
            : null,

        reasonCode,
        reasonText,
        actorAuthUserId,
        moderatedAt:
          nowIso,
      },

      warnings,
    });
  }
);


app.post(
  "/api/admin/moderation/listings/:listingId/action",
  async (req, res) => {
    const listingId =
      String(
        req.params?.listingId ||
        ""
      ).trim();

    const action =
      String(
        req.body?.action ||
        ""
      )
        .trim()
        .toLowerCase();

    const reasonCode =
      String(
        req.body?.reasonCode ||
        ""
      )
        .trim()
        .toLowerCase();

    const reasonText =
      String(
        req.body?.reasonText ||
        ""
      ).trim();

    const complaintId =
      String(
        req.body?.complaintId ||
        ""
      ).trim();

    if (!listingId) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "LISTING_ID_REQUIRED",
        });
    }

    const actionConfig =
      ADMIN_LISTING_ACTIONS[
        action
      ];

    if (!actionConfig) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "ADMIN_LISTING_ACTION_INVALID",
        });
    }

    if (
      !ADMIN_LISTING_REASON_CODES
        .has(reasonCode)
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "MODERATION_REASON_CODE_INVALID",
        });
    }

    if (
      reasonText.length < 3
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "MODERATION_REASON_REQUIRED",
        });
    }

    const access =
      await resolveStaffAccess(
        req,
        "admin"
      );

    if (!access.ok) {
      return res
        .status(
          access.status || 403
        )
        .json({
          ok: false,
          error:
            access.error ||
            "STAFF_ACCESS_DENIED",
        });
    }

    if (!supabase) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
    }

    const actorAuthUserId =
      String(
        access.actor
          ?.authUserId ||
        ""
      ).trim();

    const nowIso =
      new Date()
        .toISOString();

    try {
      const {
        data: listing,
        error:
          listingError,
      } =
        await supabase
          .from("listings")
          .select(
            [
              "id",
              "owner_id",
              "title",
              "status",
              "payload",
              "moderation_action",
              "moderation_reason",
              "moderated_at",
              "moderated_by_auth_user_id",
              "removed_at",
            ].join(",")
          )
          .eq(
            "id",
            listingId
          )
          .maybeSingle();

      if (listingError) {
        console.error(
          "[AUTODEAR][ADMIN][LISTING_LOAD_ERROR]",
          {
            listingId,
            code:
              listingError.code ||
              null,
            message:
              listingError.message ||
              null,
          }
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "ADMIN_LISTING_LOAD_FAILED",
          });
      }

      if (!listing) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "LISTING_NOT_FOUND",
          });
      }

      const owner =
        await resolveAdminListingOwner(
          listing.owner_id
        );

      const oldPayload =
        listing.payload &&
        typeof listing.payload ===
          "object" &&
        !Array.isArray(
          listing.payload
        )
          ? listing.payload
          : {};

      const nextPayload = {
        ...oldPayload,

        status:
          actionConfig.status,

        moderationRejectReason:
          reasonText,

        moderationAction:
          actionConfig
            .moderationAction,

        moderatedAt:
          nowIso,
      };

      if (
        action === "remove"
      ) {
        nextPayload.removedAt =
          nowIso;
      } else {
        delete nextPayload.removedAt;
      }

      const listingPatch = {
        status:
          actionConfig.status,

        moderation_action:
          actionConfig
            .moderationAction,

        moderation_reason:
          reasonText,

        moderated_at:
          nowIso,

        moderated_by_auth_user_id:
          actorAuthUserId,

        removed_at:
          action === "remove"
            ? nowIso
            : null,

        payload:
          nextPayload,
      };

      const {
        data: updated,
        error:
          updateError,
      } =
        await supabase
          .from("listings")
          .update(
            listingPatch
          )
          .eq(
            "id",
            listingId
          )
          .select(
            [
              "id",
              "owner_id",
              "status",
              "moderation_action",
              "moderation_reason",
              "moderated_at",
              "removed_at",
            ].join(",")
          )
          .maybeSingle();

      if (updateError) {
        console.error(
          "[AUTODEAR][ADMIN][LISTING_UPDATE_ERROR]",
          {
            listingId,
            action,
            code:
              updateError.code ||
              null,
            message:
              updateError.message ||
              null,
          }
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "ADMIN_LISTING_UPDATE_FAILED",
          });
      }

      if (!updated) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "LISTING_NOT_FOUND_AFTER_UPDATE",
          });
      }

      const auditRow = {
        actor_auth_user_id:
          actorAuthUserId,

        actor_role:
          "admin",

        action_type:
          actionConfig
            .moderationAction,

        target_type:
          "listing",

        target_id:
          listingId,

        target_owner_auth_user_id:
          owner.authUserId,

        reason_code:
          reasonCode,

        reason_text:
          reasonText,

        metadata: {
          complaintId:
            complaintId ||
            null,

          listingTitle:
            String(
              listing.title ||
              oldPayload?.title ||
              ""
            ).trim() ||
            null,

          previousStatus:
            listing.status ||
            null,

          nextStatus:
            actionConfig.status,
        },
      };

      const {
        error:
          auditError,
      } =
        await supabase
          .from(
            "moderation_actions"
          )
          .insert(
            auditRow
          );

      if (auditError) {
        console.error(
          "[AUTODEAR][ADMIN][AUDIT_INSERT_ERROR]",
          {
            listingId,
            action,
            code:
              auditError.code ||
              null,
            message:
              auditError.message ||
              null,
          }
        );

        const {
          error:
            rollbackError,
        } =
          await supabase
            .from("listings")
            .update({
              status:
                listing.status,

              payload:
                listing.payload,

              moderation_action:
                listing
                  .moderation_action,

              moderation_reason:
                listing
                  .moderation_reason,

              moderated_at:
                listing
                  .moderated_at,

              moderated_by_auth_user_id:
                listing
                  .moderated_by_auth_user_id,

              removed_at:
                listing
                  .removed_at,
            })
            .eq(
              "id",
              listingId
            );

        if (rollbackError) {
          console.error(
            "[AUTODEAR][ADMIN][AUDIT_ROLLBACK_CRITICAL]",
            {
              listingId,
              code:
                rollbackError.code ||
                null,
              message:
                rollbackError.message ||
                null,
            }
          );
        }

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "MODERATION_AUDIT_FAILED",
            rolledBack:
              !rollbackError,
          });
      }

      const notificationTitle =
        actionConfig.title;

      const notificationBody =
        `Причина: ${reasonText}`;

      let notificationCreated =
        false;

      let pushSent = 0;

      const warnings = [];

      const recipientId =
        String(
          owner.authUserId ||
          owner.ownerId ||
          ""
        ).trim();

      if (recipientId) {
        const {
          error:
            notificationError,
        } =
          await supabase
            .from(
              "notifications"
            )
            .insert({
              recipient_role:
                "user",

              recipient_id:
                recipientId,

              title:
                notificationTitle,

              body:
                notificationBody,

              type:
                "listing_moderation",

              related_type:
                "listing",

              related_id:
                listingId,
            });

        if (
          notificationError
        ) {
          console.warn(
            "[AUTODEAR][ADMIN][LISTING_NOTIFICATION_ERROR]",
            {
              listingId,
              recipientId,
              code:
                notificationError
                  .code ||
                null,
              message:
                notificationError
                  .message ||
                null,
            }
          );

          warnings.push(
            "NOTIFICATION_CREATE_FAILED"
          );
        } else {
          notificationCreated =
            true;
        }

        try {
          const pushResult =
            await sendAdminListingModerationPush({
              ownerAuthUserId:
                owner.authUserId,

              ownerEmail:
                owner.email,

              listingId,

              title:
                notificationTitle,

              body:
                notificationBody,
            });

          pushSent =
            Number(
              pushResult?.sent ||
              0
            );
        } catch (pushError) {
          console.warn(
            "[AUTODEAR][ADMIN][LISTING_PUSH_ERROR]",
            {
              listingId,
              recipientId,
              message:
                pushError?.message ||
                String(
                  pushError
                ),
            }
          );

          warnings.push(
            "PUSH_SEND_FAILED"
          );
        }
      } else {
        warnings.push(
          "LISTING_OWNER_RECIPIENT_NOT_RESOLVED"
        );
      }

      console.log(
        "[AUTODEAR][ADMIN][LISTING_MODERATED]",
        {
          listingId,
          action,
          reasonCode,
          actorAuthUserId,
          ownerAuthUserId:
            owner.authUserId,
          notificationCreated,
          pushSent,
        }
      );

      return res.json({
        ok: true,

        listing: updated,

        moderation: {
          action,
          reasonCode,
          reasonText,
          actorAuthUserId,
          moderatedAt:
            nowIso,
        },

        delivery: {
          notificationCreated,
          pushSent,
        },

        warnings,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][ADMIN][LISTING_MODERATION_FATAL]",
        {
          listingId,
          action,
          message:
            error?.message ||
            String(error),
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "ADMIN_LISTING_MODERATION_FAILED",
        });
    }
  }
);

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "AUTODEAR AI Server",
  });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "AUTODEAR AI Server",
    port: PORT,
  });
});




app.get("/api/business/services", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        [
          "id",
          "owner_id",
          "name",
          "legal_name",
          "services",
          "directions",
          "service_prices",
        ].join(",")
      )
      .eq("owner_id", userId)
      .order(
        "created_at",
        {
          ascending: true,
        }
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SERVICES_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_SERVICES_STATIONS_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    const stationIds =
      ownedStations
        .map(
          (station) =>
            String(
              station?.id || ""
            ).trim()
        )
        .filter(Boolean);

    let links = [];

    if (stationIds.length) {
      const {
        data: serviceLinks,
        error: linksError,
      } = await supabase
        .from("station_services")
        .select(
          [
            "id",
            "station_id",
            "service_id",
            "title",
            "direction",
          ].join(",")
        )
        .in(
          "station_id",
          stationIds
        );

      if (linksError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][SERVICES_LINKS_ERROR]",
          {
            userId,
            code:
              linksError.code ||
              null,
            message:
              linksError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_SERVICES_LINKS_FAILED",
        });
      }

      links =
        Array.isArray(serviceLinks)
          ? serviceLinks
          : [];
    }

    const {
      data: catalogRows,
      error: catalogError,
    } = await supabase
      .from("services")
      .select(
        [
          "id",
          "title",
          "category",
          "moderation_required",
        ].join(",")
      )
      .order(
        "title",
        {
          ascending: true,
        }
      );

    if (catalogError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SERVICES_CATALOG_LOAD_ERROR]",
        {
          userId,
          code:
            catalogError.code ||
            null,
          message:
            catalogError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "SERVICE_CATALOG_LOAD_FAILED",
      });
    }


    const businesses =
      ownedStations.map(
        (station) => {
          const stationId =
            String(
              station?.id || ""
            );

          const stationLinks =
            links
              .filter(
                (link) =>
                  String(
                    link?.station_id ||
                    ""
                  ) === stationId
              )
              .map(
                (link) => ({
                  id:
                    link.id ||
                    null,

                  stationId:
                    link.station_id ||
                    stationId,

                  serviceId:
                    link.service_id ||
                    null,

                  title:
                    link.title ||
                    "Услуга",

                  direction:
                    link.direction ||
                    null,
                })
              );

          return {
            id:
              stationId,

            name:
              station?.name ||
              station?.legal_name ||
              "Бизнес AUTODEAR",

            directions:
              Array.isArray(
                station?.directions
              )
                ? station.directions
                : [],

            services:
              stationLinks,

            servicePrices:
              station?.service_prices &&
              typeof station.service_prices ===
                "object"
                ? station.service_prices
                : {},
          };
        }
      );

    console.log(
      "[AUTODEAR][WEB_BUSINESS][SERVICES_OK]",
      {
        userId,
        businesses:
          businesses.length,
        links:
          links.length,
      }
    );

    const catalog =
      (
        Array.isArray(
          catalogRows
        )
          ? catalogRows
          : []
      )
        /*
         * Business UI shows only approved
         * global catalog entries.
         *
         * moderation_required=true remains
         * outside normal business selection
         * until moderation approves it.
         */
        .filter(
          (service) =>
            service
              ?.moderation_required !==
            true
        )
        .map(
          (service) => ({
            id:
              service.id,

            serviceId:
              service.id,

            title:
              service.title ||
              "Услуга",

            direction:
              service.category ||
              "autoservice",

            priceFrom:
              null,
          })
        );


    return res.json({
      ok: true,

      businesses,

      catalog,

      catalogCount:
        catalog.length,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][SERVICES_UNEXPECTED]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_SERVICES_FAILED",
    });
  }
});


app.patch(
  "/api/business/services/:businessId",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const userId =
      String(
        authUser?.id || ""
      ).trim();

    const businessId =
      String(
        req.params.businessId || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!businessId) {
      return res.status(400).json({
        ok: false,
        error:
          "BUSINESS_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      /*
       * SECURITY:
       * Never trust businessId from browser.
       * The station must belong to the
       * authenticated Supabase user.
       */
      const {
        data: station,
        error: stationError,
      } = await supabase
        .from("stations")
        .select(
          [
            "id",
            "owner_id",
            "name",
            "legal_name",
            "service_prices",
          ].join(",")
        )
        .eq(
          "id",
          businessId
        )
        .eq(
          "owner_id",
          userId
        )
        .maybeSingle();

      if (stationError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][SERVICES_OWNER_ERROR]",
          {
            userId,
            businessId,
            code:
              stationError.code ||
              null,
            message:
              stationError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_ACCESS_DENIED",
        });
      }

      const requestedServices =
        Array.isArray(
          req.body?.services
        )
          ? req.body.services
          : null;

      if (!requestedServices) {
        return res.status(400).json({
          ok: false,
          error:
            "SERVICES_REQUIRED",
        });
      }

      /*
       * Browser may select only services that
       * already exist in the global catalog.
       * Creating new global services is reserved
       * for the moderation/admin workflow.
       */
      const requestedMap =
        new Map();

      for (
        const raw of
        requestedServices
      ) {
        const serviceId =
          String(
            raw?.serviceId ||
            raw?.id ||
            ""
          ).trim();

        if (!serviceId) {
          continue;
        }

        requestedMap.set(
          serviceId,
          {
            serviceId,

            title:
              String(
                raw?.title || ""
              ).trim(),

            direction:
              String(
                raw?.direction || ""
              ).trim(),
          }
        );
      }

      const requestedIds =
        Array.from(
          requestedMap.keys()
        );

      let catalogRows = [];

      if (requestedIds.length) {
        const {
          data: catalog,
          error: catalogError,
        } = await supabase
          .from("services")
          .select(
            [
              "id",
              "title",
              "category",
            ].join(",")
          )
          .in(
            "id",
            requestedIds
          );

        if (catalogError) {
          console.error(
            "[AUTODEAR][WEB_BUSINESS][SERVICE_CATALOG_ERROR]",
            {
              userId,
              businessId,
              code:
                catalogError.code ||
                null,
              message:
                catalogError.message ||
                null,
            }
          );

          return res.status(500).json({
            ok: false,
            error:
              "SERVICE_CATALOG_LOOKUP_FAILED",
          });
        }

        catalogRows =
          Array.isArray(catalog)
            ? catalog
            : [];

        const validIds =
          new Set(
            catalogRows.map(
              (item) =>
                String(
                  item?.id || ""
                )
            )
          );

        const invalidIds =
          requestedIds.filter(
            (id) =>
              !validIds.has(id)
          );

        if (invalidIds.length) {
          return res.status(400).json({
            ok: false,
            error:
              "UNKNOWN_SERVICE",
            invalidServiceIds:
              invalidIds,
          });
        }
      }

      const {
        error: deleteError,
      } = await supabase
        .from("station_services")
        .delete()
        .eq(
          "station_id",
          businessId
        );

      if (deleteError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][SERVICES_CLEAR_ERROR]",
          {
            userId,
            businessId,
            code:
              deleteError.code ||
              null,
            message:
              deleteError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_SERVICES_CLEAR_FAILED",
        });
      }

      const rows =
        catalogRows.map(
          (catalogItem) => {
            const serviceId =
              String(
                catalogItem?.id || ""
              );

            const requested =
              requestedMap.get(
                serviceId
              ) || {};

            const title =
              String(
                catalogItem?.title ||
                requested.title ||
                "Услуга"
              ).trim();

            const direction =
              String(
                requested.direction ||
                catalogItem?.category ||
                ""
              ).trim();

            return {
              id:
                `${businessId}_${serviceId}`,

              station_id:
                businessId,

              service_id:
                serviceId,

              title,

              direction,
            };
          }
        );

      if (rows.length) {
        const {
          error: insertError,
        } = await supabase
          .from("station_services")
          .upsert(rows);

        if (insertError) {
          console.error(
            "[AUTODEAR][WEB_BUSINESS][SERVICES_SAVE_ERROR]",
            {
              userId,
              businessId,
              code:
                insertError.code ||
                null,
              message:
                insertError.message ||
                null,
            }
          );

          return res.status(500).json({
            ok: false,
            error:
              "BUSINESS_SERVICES_SAVE_FAILED",
          });
        }
      }

      const titles =
        rows.map(
          (row) =>
            row.title
        );

      const directions =
        Array.from(
          new Set(
            rows
              .map(
                (row) =>
                  row.direction
              )
              .filter(Boolean)
          )
        );

      const stationPatch = {
        services:
          titles,

        directions,

        updated_at:
          new Date()
            .toISOString(),
      };

      if (
        req.body?.servicePrices &&
        typeof req.body.servicePrices ===
          "object" &&
        !Array.isArray(
          req.body.servicePrices
        )
      ) {
        stationPatch.service_prices =
          req.body.servicePrices;
      }

      const {
        error: stationUpdateError,
      } = await supabase
        .from("stations")
        .update(
          stationPatch
        )
        .eq(
          "id",
          businessId
        )
        .eq(
          "owner_id",
          userId
        );

      if (stationUpdateError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][SERVICES_STATION_UPDATE_ERROR]",
          {
            userId,
            businessId,
            code:
              stationUpdateError.code ||
              null,
            message:
              stationUpdateError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_SERVICES_STATION_UPDATE_FAILED",
        });
      }

      console.log(
        "[AUTODEAR][WEB_BUSINESS][SERVICES_UPDATED]",
        {
          userId,
          businessId,
          services:
            rows.length,
          directions:
            directions.length,
        }
      );

      return res.json({
        ok: true,

        business: {
          id:
            businessId,

          name:
            station?.name ||
            station?.legal_name ||
            "Бизнес AUTODEAR",

          services:
            rows.map(
              (row) => ({
                id:
                  row.id,

                stationId:
                  row.station_id,

                serviceId:
                  row.service_id,

                title:
                  row.title,

                direction:
                  row.direction,
              })
            ),

          directions,

          servicePrices:
            stationPatch.service_prices ||
            station?.service_prices ||
            {},
        },
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SERVICES_UPDATE_UNEXPECTED]",
        {
          userId,
          businessId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_SERVICES_UPDATE_FAILED",
      });
    }
  }
);


app.get("/api/business/availability", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,owner_id,name,legal_name"
      )
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_STATIONS_ERROR]",
        stationsError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    if (!ownedStations.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const stationIds =
      ownedStations
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    const {
      data: rows,
      error: availabilityError,
    } = await supabase
      .from("business_availability")
      .select("*")
      .in(
        "business_id",
        stationIds
      );

    if (availabilityError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_LOAD_ERROR]",
        availabilityError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_AVAILABILITY_LOAD_FAILED",
      });
    }

    const availabilityByBusiness =
      new Map(
        (
          Array.isArray(rows)
            ? rows
            : []
        ).map((row) => [
          String(
            row.business_id
          ),
          row,
        ])
      );

    const availability =
      ownedStations.map(
        (station) => {
          const businessId =
            String(
              station.id
            );

          const row =
            availabilityByBusiness.get(
              businessId
            );

          return {
            businessId,

            businessName:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",

            workingDays:
              row?.working_days || {
                mon: true,
                tue: true,
                wed: true,
                thu: true,
                fri: true,
                sat: true,
                sun: false,
              },

            openTime:
              row?.open_time ||
              "09:00",

            closeTime:
              row?.close_time ||
              "18:00",

            breakEnabled:
              row?.break_enabled !==
              false,

            breakStart:
              row?.break_start ||
              "13:00",

            breakEnd:
              row?.break_end ||
              "14:00",

            slotMinutes:
              Number(
                row?.slot_minutes ||
                60
              ),

            postsCount:
              Number(
                row?.posts_count ||
                1
              ),

            closedDates:
              row?.closed_dates ||
              {},

            fullyBookedDates:
              row?.fully_booked_dates ||
              {},

            blockedSlots:
              row?.blocked_slots ||
              {},

            updatedAt:
              row?.updated_at ||
              null,
          };
        }
      );

    return res.json({
      ok: true,
      availability,
      count:
        availability.length,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_AVAILABILITY_FAILED",
    });
  }
});


app.patch("/api/business/availability/:businessId", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  const businessId =
    String(
      req.params?.businessId ||
      ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!businessId) {
    return res.status(400).json({
      ok: false,
      error:
        "BUSINESS_ID_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * Never trust a business id merely
     * because it came from the browser.
     * The station must belong to the
     * authenticated Supabase user.
     */
    const {
      data: station,
      error: stationError,
    } = await supabase
      .from("stations")
      .select(
        "id,owner_id,name,legal_name"
      )
      .eq(
        "id",
        businessId
      )
      .eq(
        "owner_id",
        userId
      )
      .maybeSingle();

    if (stationError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_PATCH_STATION_ERROR]",
        stationError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    if (!station) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const {
      data: current,
      error: currentError,
    } = await supabase
      .from("business_availability")
      .select("*")
      .eq(
        "business_id",
        businessId
      )
      .maybeSingle();

    if (currentError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_PATCH_LOAD_ERROR]",
        currentError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_AVAILABILITY_LOAD_FAILED",
      });
    }

    const body =
      req.body || {};

    const next = {
      business_id:
        businessId,

      working_days:
        body.workingDays ??
        current?.working_days ??
        {
          mon: true,
          tue: true,
          wed: true,
          thu: true,
          fri: true,
          sat: true,
          sun: false,
        },

      open_time:
        body.openTime ??
        current?.open_time ??
        "09:00",

      close_time:
        body.closeTime ??
        current?.close_time ??
        "18:00",

      break_enabled:
        body.breakEnabled ??
        current?.break_enabled ??
        true,

      break_start:
        body.breakStart ??
        current?.break_start ??
        "13:00",

      break_end:
        body.breakEnd ??
        current?.break_end ??
        "14:00",

      slot_minutes:
        Number(
          body.slotMinutes ??
          current?.slot_minutes ??
          60
        ),

      posts_count:
        Number(
          body.postsCount ??
          current?.posts_count ??
          1
        ),

      closed_dates:
        body.closedDates ??
        current?.closed_dates ??
        {},

      fully_booked_dates:
        body.fullyBookedDates ??
        current?.fully_booked_dates ??
        {},

      blocked_slots:
        body.blockedSlots ??
        current?.blocked_slots ??
        {},

      updated_at:
        new Date().toISOString(),
    };

    if (
      !Number.isInteger(
        next.slot_minutes
      ) ||
      next.slot_minutes < 15
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "SLOT_MINUTES_INVALID",
      });
    }

    if (
      !Number.isInteger(
        next.posts_count
      ) ||
      next.posts_count < 1
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "POSTS_COUNT_INVALID",
      });
    }

    const timePattern =
      /^\d{2}:\d{2}$/;

    for (
      const value
      of [
        next.open_time,
        next.close_time,
        next.break_start,
        next.break_end,
      ]
    ) {
      if (
        !timePattern.test(
          String(value)
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_TIME_INVALID",
        });
      }
    }

    const {
      data: saved,
      error: saveError,
    } = await supabase
      .from(
        "business_availability"
      )
      .upsert(
        next,
        {
          onConflict:
            "business_id",
        }
      )
      .select("*")
      .single();

    if (saveError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_SAVE_ERROR]",
        saveError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_AVAILABILITY_SAVE_FAILED",
      });
    }

    return res.json({
      ok: true,

      availability: {
        businessId:
          saved.business_id,

        businessName:
          station.name ||
          station.legal_name ||
          "Бизнес AUTODEAR",

        workingDays:
          saved.working_days ||
          {},

        openTime:
          saved.open_time,

        closeTime:
          saved.close_time,

        breakEnabled:
          saved.break_enabled !==
          false,

        breakStart:
          saved.break_start,

        breakEnd:
          saved.break_end,

        slotMinutes:
          Number(
            saved.slot_minutes ||
            60
          ),

        postsCount:
          Number(
            saved.posts_count ||
            1
          ),

        closedDates:
          saved.closed_dates ||
          {},

        fullyBookedDates:
          saved.fully_booked_dates ||
          {},

        blockedSlots:
          saved.blocked_slots ||
          {},

        updatedAt:
          saved.updated_at ||
          null,
      },
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][AVAILABILITY_PATCH_FATAL]",
      {
        userId,
        businessId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_AVAILABILITY_SAVE_FAILED",
    });
  }
});





app.get("/api/business/card", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * Source of truth for the public business
     * card is stations.
     *
     * Browser does not supply an owner id.
     * We always resolve stations using the
     * authenticated Supabase user.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("*")
      .eq(
        "owner_id",
        userId
      )
      .order(
        "created_at",
        {
          ascending: true,
        }
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][CARD_LOAD_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CARD_LOAD_FAILED",
      });
    }

    const businesses =
      (
        Array.isArray(stations)
          ? stations
          : []
      ).map((station) => ({
        id:
          station.id,

        name:
          station.name ||
          "",

        legalName:
          station.legal_name ||
          "",

        businessType:
          station.business_type ||
          "",

        phone:
          station.phone ||
          "",

        email:
          station.email ||
          "",

        city:
          station.city ||
          "",

        address:
          station.address ||
          "",

        addressFull:
          station.address_full ||
          station.address ||
          "",

        latitude:
          station.latitude == null
            ? null
            : Number(
                station.latitude
              ),

        longitude:
          station.longitude == null
            ? null
            : Number(
                station.longitude
              ),

        timezone:
          station.timezone ||
          "",

        workHours:
          station.work_hours ||
          "",

        workSchedule:
          Array.isArray(
            station.work_schedule
          )
            ? station.work_schedule
            : [],

        works24x7:
          station.works_24_7 === true,

        description:
          station.description ||
          "",

        priceVisible:
          station.price_visible === true,

        onlineBookingEnabled:
          station.online_booking_enabled === true,

        internalCalendarEnabled:
          station.internal_calendar_enabled !==
          false,

        experienceYears:
          Number(
            station.experience_years ||
            0
          ),
        experienceQualifier:
          station.experience_qualifier || null,

        warrantyDays:
          Number(
            station.warranty_days ||
            0
          ),

        photo:
          station.photo_url ||
          station.photo ||
          station.image ||
          "",

        gallery:
          Array.isArray(
            station.gallery
          )
            ? station.gallery
            : (
                Array.isArray(
                  station.photos
                )
                  ? station.photos
                  : (
                      Array.isArray(
                        station.images
                      )
                        ? station.images
                        : []
                    )
              ),

        siteUrl:
          station.site_url ||
          "",

        vkUrl:
          station.vk_url ||
          "",

        maxUrl:
          station.max_url ||
          "",

        isActive:
          station.is_active === true,

        status:
          station.status ||
          "",

        createdAt:
          station.created_at ||
          null,

        updatedAt:
          station.updated_at ||
          null,
      }));

    return res.json({
      ok: true,
      businesses,
      count:
        businesses.length,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][CARD_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_CARD_LOAD_FAILED",
    });
  }
});


app.post(
  "/api/business/card/:businessId/photo",
  businessCardPhotoUpload.single("image"),
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const userId =
      String(
        authUser?.id || ""
      ).trim();

    const businessId =
      String(
        req.params?.businessId || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!businessId) {
      return res.status(400).json({
        ok: false,
        error:
          "BUSINESS_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      /*
       * Никогда не доверяем businessId,
       * полученному из браузера.
       */
      const {
        data: station,
        error: stationError,
      } = await supabase
        .from("stations")
        .select("id,owner_id")
        .eq("id", businessId)
        .eq("owner_id", userId)
        .maybeSingle();

      if (stationError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][PHOTO_OWNER_ERROR]",
          stationError
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CARD_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_ACCESS_REQUIRED",
        });
      }

      const file = req.file;

      if (!file?.buffer?.length) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_PHOTO_REQUIRED",
        });
      }

      const mimeType =
        String(
          file.mimetype || ""
        ).toLowerCase();

      const extensionByMime = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
      };

      const extension =
        extensionByMime[mimeType];

      if (!extension) {
        return res.status(415).json({
          ok: false,
          error:
            "BUSINESS_PHOTO_TYPE_UNSUPPORTED",
        });
      }

      const bucket =
        "business-photos";

      const storagePath =
        `${userId}/main_${Date.now()}_${Math.random()
          .toString(36)
          .slice(2, 10)}.${extension}`;

      const {
        error: uploadError,
      } = await supabase.storage
        .from(bucket)
        .upload(
          storagePath,
          file.buffer,
          {
            contentType: mimeType,
            upsert: false,
          }
        );

      if (uploadError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][PHOTO_UPLOAD_ERROR]",
          uploadError
        );

        return res.status(502).json({
          ok: false,
          error:
            "BUSINESS_PHOTO_UPLOAD_FAILED",
        });
      }

      const {
        data: publicData,
      } = supabase.storage
        .from(bucket)
        .getPublicUrl(storagePath);

      const photoUrl =
        String(
          publicData?.publicUrl || ""
        ).trim();

      if (!photoUrl) {
        return res.status(502).json({
          ok: false,
          error:
            "BUSINESS_PHOTO_URL_FAILED",
        });
      }

      /*
       * Сразу делаем новое изображение
       * основной фотографией станции.
       */
      const {
        error: updateError,
      } = await supabase
        .from("stations")
        .update({
          photo_url: photoUrl,
        })
        .eq("id", businessId)
        .eq("owner_id", userId);

      if (updateError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][PHOTO_CARD_UPDATE_ERROR]",
          updateError
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_PHOTO_CARD_UPDATE_FAILED",
        });
      }

      return res.json({
        ok: true,
        businessId,
        photoUrl,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][PHOTO_FATAL]",
        {
          userId,
          businessId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_PHOTO_UPLOAD_FAILED",
      });
    }
  }
);


app.patch("/api/business/card/:businessId", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  const businessId =
    String(
      req.params?.businessId ||
      ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!businessId) {
    return res.status(400).json({
      ok: false,
      error:
        "BUSINESS_ID_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * businessId from browser is never trusted
     * by itself. The requested station must
     * belong to the authenticated owner.
     */
    const {
      data: station,
      error: stationError,
    } = await supabase
      .from("stations")
      .select("*")
      .eq(
        "id",
        businessId
      )
      .eq(
        "owner_id",
        userId
      )
      .maybeSingle();

    if (stationError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][CARD_OWNER_ERROR]",
        {
          userId,
          businessId,
          code:
            stationError.code ||
            null,
          message:
            stationError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CARD_LOOKUP_FAILED",
      });
    }

    if (!station) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const body =
      req.body &&
      typeof req.body === "object" &&
      !Array.isArray(req.body)
        ? req.body
        : {};

    const patch = {};

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "name"
      )
    ) {
      const name =
        String(
          body.name || ""
        ).trim();

      if (!name) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_NAME_REQUIRED",
        });
      }

      patch.name = name;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "phone"
      )
    ) {
      const phone =
        String(
          body.phone || ""
        ).trim();

      if (
        phone.replace(
          /\D/g,
          ""
        ).length < 11
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_PHONE_INVALID",
        });
      }

      patch.phone = phone;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "city"
      )
    ) {
      patch.city =
        String(
          body.city || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "address"
      )
    ) {
      const address =
        String(
          body.address || ""
        ).trim();

      if (!address) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_ADDRESS_REQUIRED",
        });
      }

      patch.address =
        address;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "addressFull"
      )
    ) {
      patch.address_full =
        String(
          body.addressFull || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "description"
      )
    ) {
      patch.description =
        String(
          body.description || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "workHours"
      )
    ) {
      patch.work_hours =
        String(
          body.workHours || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "workSchedule"
      )
    ) {
      if (
        !Array.isArray(
          body.workSchedule
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_WORK_SCHEDULE_INVALID",
        });
      }

      patch.work_schedule =
        body.workSchedule;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "works24x7"
      )
    ) {
      patch.works_24_7 =
        body.works24x7 === true;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "priceVisible"
      )
    ) {
      patch.price_visible =
        body.priceVisible === true;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "onlineBookingEnabled"
      )
    ) {
      patch.online_booking_enabled =
        body.onlineBookingEnabled ===
        true;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "isActive"
      )
    ) {
      const isActive =
        body.isActive === true;

      patch.is_active =
        isActive;

      patch.status =
        isActive
          ? "active"
          : "inactive";
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "experienceYears"
      )
    ) {
      const value =
        Number(
          body.experienceYears
        );

      if (
        !Number.isFinite(value) ||
        value < 0
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_EXPERIENCE_INVALID",
        });
      }

      patch.experience_years =
        value;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "warrantyDays"
      )
    ) {
      const value =
        Number(
          body.warrantyDays
        );

      if (
        !Number.isFinite(value) ||
        value < 0
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_WARRANTY_INVALID",
        });
      }

      patch.warranty_days =
        value;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "siteUrl"
      )
    ) {
      patch.site_url =
        String(
          body.siteUrl || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "vkUrl"
      )
    ) {
      patch.vk_url =
        String(
          body.vkUrl || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "maxUrl"
      )
    ) {
      patch.max_url =
        String(
          body.maxUrl || ""
        ).trim();
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "latitude"
      )
    ) {
      const latitude =
        body.latitude == null ||
        body.latitude === ""
          ? null
          : Number(
              body.latitude
            );

      if (
        latitude != null &&
        (
          !Number.isFinite(latitude) ||
          latitude < -90 ||
          latitude > 90
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LATITUDE_INVALID",
        });
      }

      patch.latitude =
        latitude;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "longitude"
      )
    ) {
      const longitude =
        body.longitude == null ||
        body.longitude === ""
          ? null
          : Number(
              body.longitude
            );

      if (
        longitude != null &&
        (
          !Number.isFinite(longitude) ||
          longitude < -180 ||
          longitude > 180
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LONGITUDE_INVALID",
        });
      }

      patch.longitude =
        longitude;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "timezone"
      )
    ) {
      patch.timezone =
        String(
          body.timezone || ""
        ).trim();
    }

    /*
     * Photo upload itself will be handled
     * separately. This endpoint accepts only
     * already stored/public photo URLs.
     */
    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "photo"
      )
    ) {
      const photo =
        String(
          body.photo || ""
        ).trim();

      patch.image =
        photo;

      patch.photo =
        photo;

      patch.photo_url =
        photo;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        body,
        "gallery"
      )
    ) {
      if (
        !Array.isArray(
          body.gallery
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_GALLERY_INVALID",
        });
      }

      const gallery =
        body.gallery
          .map(
            (item) =>
              String(
                item || ""
              ).trim()
          )
          .filter(Boolean);

      patch.gallery =
        gallery;

      patch.photos =
        gallery;

      patch.images =
        gallery;
    }

    if (
      !Object.keys(patch).length
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "BUSINESS_CARD_PATCH_EMPTY",
      });
    }

    patch.updated_at =
      new Date().toISOString();

    const {
      data: updated,
      error: updateError,
    } = await supabase
      .from("stations")
      .update(
        patch
      )
      .eq(
        "id",
        businessId
      )
      .eq(
        "owner_id",
        userId
      )
      .select("*")
      .single();

    if (updateError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][CARD_UPDATE_ERROR]",
        {
          userId,
          businessId,
          code:
            updateError.code ||
            null,
          message:
            updateError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CARD_UPDATE_FAILED",
      });
    }

    return res.json({
      ok: true,

      business: {
        id:
          updated.id,

        name:
          updated.name ||
          "",

        legalName:
          updated.legal_name ||
          "",

        phone:
          updated.phone ||
          "",

        email:
          updated.email ||
          "",

        city:
          updated.city ||
          "",

        address:
          updated.address ||
          "",

        addressFull:
          updated.address_full ||
          updated.address ||
          "",

        latitude:
          updated.latitude == null
            ? null
            : Number(
                updated.latitude
              ),

        longitude:
          updated.longitude == null
            ? null
            : Number(
                updated.longitude
              ),

        timezone:
          updated.timezone ||
          "",

        workHours:
          updated.work_hours ||
          "",

        workSchedule:
          Array.isArray(
            updated.work_schedule
          )
            ? updated.work_schedule
            : [],

        works24x7:
          updated.works_24_7 === true,

        description:
          updated.description ||
          "",

        priceVisible:
          updated.price_visible === true,

        onlineBookingEnabled:
          updated.online_booking_enabled === true,

        experienceYears:
          Number(
            updated.experience_years ||
            0
          ),

        warrantyDays:
          Number(
            updated.warranty_days ||
            0
          ),

        photo:
          updated.photo_url ||
          updated.photo ||
          updated.image ||
          "",

        gallery:
          Array.isArray(
            updated.gallery
          )
            ? updated.gallery
            : [],

        siteUrl:
          updated.site_url ||
          "",

        vkUrl:
          updated.vk_url ||
          "",

        maxUrl:
          updated.max_url ||
          "",

        isActive:
          updated.is_active === true,

        status:
          updated.status ||
          "",

        updatedAt:
          updated.updated_at ||
          null,
      },
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][CARD_UPDATE_FATAL]",
      {
        userId,
        businessId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_CARD_UPDATE_FAILED",
    });
  }
});


app.get("/api/business/reviews", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * Never trust a station id supplied by
     * the browser. Resolve every business
     * through the authenticated owner.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,name,legal_name,city,address"
      )
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVIEWS_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    const stationIds =
      ownedStations
        .map(
          (station) =>
            String(
              station?.id || ""
            ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    /*
     * Reviews historically support both
     * target_type = station/business and
     * station_id. Fetch the owner's review
     * universe using both relationships,
     * then de-duplicate by review id.
     */
    const [
      stationReviewsResult,
      targetReviewsResult,
    ] = await Promise.all([
      supabase
        .from("reviews")
        .select(
          [
            "id",
            "target_type",
            "target_id",
            "author_id",
            "source_type",
            "source_id",
            "station_id",
            "stars",
            "text",
            "verified",
            "status",
            "created_at",
            "updated_at",
          ].join(",")
        )
        .in(
          "station_id",
          stationIds
        )
        .eq(
          "status",
          "published"
        )
        .order(
          "created_at",
          {
            ascending: false,
          }
        ),

      supabase
        .from("reviews")
        .select(
          [
            "id",
            "target_type",
            "target_id",
            "author_id",
            "source_type",
            "source_id",
            "station_id",
            "stars",
            "text",
            "verified",
            "status",
            "created_at",
            "updated_at",
          ].join(",")
        )
        .in(
          "target_type",
          [
            "station",
            "business",
          ]
        )
        .in(
          "target_id",
          stationIds
        )
        .eq(
          "status",
          "published"
        )
        .order(
          "created_at",
          {
            ascending: false,
          }
        ),
    ]);

    if (stationReviewsResult.error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVIEWS_STATION_QUERY_ERROR]",
        {
          userId,
          stationIds,
          code:
            stationReviewsResult.error.code ||
            null,
          message:
            stationReviewsResult.error.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REVIEWS_LOAD_FAILED",
      });
    }

    if (targetReviewsResult.error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVIEWS_TARGET_QUERY_ERROR]",
        {
          userId,
          stationIds,
          code:
            targetReviewsResult.error.code ||
            null,
          message:
            targetReviewsResult.error.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REVIEWS_LOAD_FAILED",
      });
    }

    const stationMap =
      new Map(
        ownedStations.map(
          (station) => [
            String(station.id),
            station,
          ]
        )
      );

    const reviewMap =
      new Map();

    [
      ...(Array.isArray(
        stationReviewsResult.data
      )
        ? stationReviewsResult.data
        : []),

      ...(Array.isArray(
        targetReviewsResult.data
      )
        ? targetReviewsResult.data
        : []),
    ].forEach((review) => {
      const reviewId =
        String(
          review?.id || ""
        ).trim();

      if (reviewId) {
        reviewMap.set(
          reviewId,
          review
        );
      }
    });

    const reviews =
      Array.from(
        reviewMap.values()
      )
        .map((review) => {
          const stationId =
            String(
              review?.station_id ||
              (
                [
                  "station",
                  "business",
                ].includes(
                  String(
                    review?.target_type ||
                    ""
                  )
                )
                  ? review?.target_id
                  : ""
              ) ||
              ""
            ).trim();

          const station =
            stationMap.get(
              stationId
            ) || null;

          return {
            id:
              review.id,

            stationId,

            stationName:
              station?.name ||
              station?.legal_name ||
              "Бизнес AUTODEAR",

            authorId:
              review.author_id ||
              null,

            sourceType:
              review.source_type ||
              null,

            sourceId:
              review.source_id ||
              null,

            stars:
              Number(
                review.stars ||
                0
              ),

            text:
              String(
                review.text ||
                ""
              ),

            verified:
              review.verified ===
              true,

            status:
              review.status ||
              "published",

            createdAt:
              review.created_at ||
              null,

            updatedAt:
              review.updated_at ||
              review.created_at ||
              null,
          };
        })
        .sort(
          (a, b) =>
            String(
              b.createdAt || ""
            ).localeCompare(
              String(
                a.createdAt || ""
              )
            )
        );

    const total =
      reviews.length;

    const verified =
      reviews.filter(
        (review) =>
          review.verified === true
      ).length;

    const rating =
      total
        ? Math.round(
            (
              reviews.reduce(
                (sum, review) =>
                  sum +
                  Number(
                    review.stars ||
                    0
                  ),
                0
              ) /
              total
            ) *
            10
          ) / 10
        : 0;

    return res.json({
      ok: true,

      summary: {
        total,
        verified,
        rating,
      },

      reviews,

      businesses:
        ownedStations.map(
          (station) => ({
            id:
              station.id,

            name:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",

            city:
              station.city ||
              "",

            address:
              station.address ||
              "",
          })
        ),
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REVIEWS_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_REVIEWS_LOAD_FAILED",
    });
  }
});


app.patch("/api/business/reviews/read", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * The browser does not send station ids.
     * Resolve businesses only through the
     * authenticated owner.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("id,owner_id")
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVIEWS_READ_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const stationIds =
      (
        Array.isArray(stations)
          ? stations
          : []
      )
        .map(
          (station) =>
            String(
              station?.id || ""
            ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    /*
     * Mark only unread review events belonging
     * to this authenticated owner's businesses.
     *
     * The review rows themselves are untouched.
     */
    const {
      data: updatedRows,
      error: updateError,
    } = await supabase
      .from("notifications")
      .update({
        is_read: true,
      })
      .eq(
        "recipient_role",
        "business"
      )
      .eq(
        "type",
        "business_new_review"
      )
      .eq(
        "is_read",
        false
      )
      .in(
        "recipient_id",
        stationIds
      )
      .select("id");

    if (updateError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVIEWS_READ_UPDATE_ERROR]",
        {
          userId,
          stationIds,
          code:
            updateError.code ||
            null,
          message:
            updateError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REVIEWS_MARK_READ_FAILED",
      });
    }

    const markedRead =
      Array.isArray(updatedRows)
        ? updatedRows.length
        : 0;

    console.log(
      "[AUTODEAR][WEB_BUSINESS][REVIEWS_MARKED_READ]",
      {
        userId,
        stationIds,
        markedRead,
      }
    );

    return res.json({
      ok: true,
      markedRead,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REVIEWS_READ_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_REVIEWS_MARK_READ_FAILED",
    });
  }
});



app.get("/api/business/notifications", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * Browser does not decide which business
     * notifications it is allowed to see.
     * Resolve stations from authenticated owner.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,name,legal_name"
      )
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][NOTIFICATIONS_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    const stationIds =
      ownedStations
        .map(
          (station) =>
            String(
              station?.id || ""
            ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    /*
     * Reviews have their own section and badge.
     * Do not duplicate business_new_review here.
     */
    const {
      data: rows,
      error: notificationsError,
    } = await supabase
      .from("notifications")
      .select(
        [
          "id",
          "recipient_role",
          "recipient_id",
          "title",
          "body",
          "type",
          "related_type",
          "related_id",
          "is_read",
          "created_at",
        ].join(",")
      )
      .eq(
        "recipient_role",
        "business"
      )
      .neq(
        "type",
        "business_new_review"
      )
      .in(
        "recipient_id",
        stationIds
      )
      .order(
        "created_at",
        {
          ascending: false,
        }
      )
      .limit(200);

    if (notificationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][NOTIFICATIONS_LOAD_ERROR]",
        {
          userId,
          stationIds,
          code:
            notificationsError.code ||
            null,
          message:
            notificationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_NOTIFICATIONS_LOAD_FAILED",
      });
    }

    const stationMap =
      new Map(
        ownedStations.map(
          (station) => [
            String(
              station.id
            ),
            station,
          ]
        )
      );

    const notifications =
      (
        Array.isArray(rows)
          ? rows
          : []
      ).map((row) => {
        const recipientId =
          String(
            row?.recipient_id || ""
          ).trim();

        const station =
          stationMap.get(
            recipientId
          ) || null;

        return {
          id:
            row.id,

          businessId:
            recipientId,

          businessName:
            station?.name ||
            station?.legal_name ||
            "Бизнес AUTODEAR",

          title:
            String(
              row?.title ||
              "Уведомление"
            ),

          body:
            String(
              row?.body || ""
            ),

          type:
            row?.type ||
            "system",

          relatedType:
            row?.related_type ||
            null,

          relatedId:
            row?.related_id ||
            null,

          isRead:
            row?.is_read === true,

          createdAt:
            row?.created_at ||
            null,
        };
      });

    const unread =
      notifications.filter(
        (item) =>
          item.isRead !== true
      ).length;

    return res.json({
      ok: true,

      summary: {
        total:
          notifications.length,

        unread,
      },

      notifications,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][NOTIFICATIONS_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_NOTIFICATIONS_LOAD_FAILED",
    });
  }
});


app.patch(
  "/api/business/notifications/:id/read",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const userId =
      String(
        authUser?.id || ""
      ).trim();

    const notificationId =
      String(
        req.params?.id || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!notificationId) {
      return res.status(400).json({
        ok: false,
        error:
          "NOTIFICATION_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      const {
        data: stations,
        error: stationsError,
      } = await supabase
        .from("stations")
        .select("id")
        .eq(
          "owner_id",
          userId
        );

      if (stationsError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LOOKUP_FAILED",
        });
      }

      const stationIds =
        (
          Array.isArray(stations)
            ? stations
            : []
        )
          .map(
            (station) =>
              String(
                station?.id || ""
              ).trim()
          )
          .filter(Boolean);

      if (!stationIds.length) {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_ACCESS_REQUIRED",
        });
      }

      /*
       * Update succeeds only if notification
       * belongs to one of this owner's stations.
       */
      const {
        data: updatedRows,
        error: updateError,
      } = await supabase
        .from("notifications")
        .update({
          is_read: true,
        })
        .eq(
          "id",
          notificationId
        )
        .eq(
          "recipient_role",
          "business"
        )
        .neq(
          "type",
          "business_new_review"
        )
        .in(
          "recipient_id",
          stationIds
        )
        .select("id");

      if (updateError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][NOTIFICATION_READ_ERROR]",
          {
            userId,
            notificationId,
            code:
              updateError.code ||
              null,
            message:
              updateError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_NOTIFICATION_READ_FAILED",
        });
      }

      if (
        !Array.isArray(
          updatedRows
        ) ||
        !updatedRows.length
      ) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_NOTIFICATION_NOT_FOUND",
        });
      }

      return res.json({
        ok: true,
        notificationId,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][NOTIFICATION_READ_FATAL]",
        {
          userId,
          notificationId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_NOTIFICATION_READ_FAILED",
      });
    }
  }
);


app.patch(
  "/api/business/notifications/read-all",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const userId =
      String(
        authUser?.id || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      const {
        data: stations,
        error: stationsError,
      } = await supabase
        .from("stations")
        .select("id")
        .eq(
          "owner_id",
          userId
        );

      if (stationsError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LOOKUP_FAILED",
        });
      }

      const stationIds =
        (
          Array.isArray(stations)
            ? stations
            : []
        )
          .map(
            (station) =>
              String(
                station?.id || ""
              ).trim()
          )
          .filter(Boolean);

      if (!stationIds.length) {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_ACCESS_REQUIRED",
        });
      }

      const {
        data: updatedRows,
        error: updateError,
      } = await supabase
        .from("notifications")
        .update({
          is_read: true,
        })
        .eq(
          "recipient_role",
          "business"
        )
        .eq(
          "is_read",
          false
        )
        .neq(
          "type",
          "business_new_review"
        )
        .in(
          "recipient_id",
          stationIds
        )
        .select("id");

      if (updateError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][NOTIFICATIONS_READ_ALL_ERROR]",
          {
            userId,
            stationIds,
            code:
              updateError.code ||
              null,
            message:
              updateError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_NOTIFICATIONS_READ_ALL_FAILED",
        });
      }

      return res.json({
        ok: true,

        markedRead:
          Array.isArray(
            updatedRows
          )
            ? updatedRows.length
            : 0,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][NOTIFICATIONS_READ_ALL_FATAL]",
        {
          userId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_NOTIFICATIONS_READ_ALL_FAILED",
      });
    }
  }
);



app.get("/api/business/chats", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const userId =
    String(
      authResult?.user?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * A business sees only chats where
     * business_owner_id is the authenticated user.
     */
    const {
      data: rows,
      error,
    } = await supabase
      .from("chats")
      .select("*")
      .eq(
        "business_owner_id",
        userId
      )
      .order(
        "updated_at",
        {
          ascending: false,
        }
      )
      .limit(200);

    if (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][CHATS_LOAD_ERROR]",
        {
          userId,
          code:
            error.code || null,
          message:
            error.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CHATS_LOAD_FAILED",
      });
    }

    const chats =
      (
        Array.isArray(rows)
          ? rows
          : []
      ).map((row) => ({
        id:
          row.id,

        chatType:
          row.chat_type ||
          "service",

        stationId:
          row.station_id ||
          null,

        businessOwnerId:
          row.business_owner_id ||
          null,

        userId:
          row.user_id ||
          null,

        buyerId:
          row.buyer_id ||
          null,

        sellerId:
          row.seller_id ||
          null,

        userName:
          row.user_name ||
          "Клиент AUTODEAR",

        userPhone:
          row.user_phone ||
          null,

        userAvatarUrl:
          row.user_avatar_url ||
          null,

        businessPhoto:
          row.business_photo ||
          null,

        businessAvatarUrl:
          row.business_avatar_url ||
          null,

        sellerAvatarUrl:
          row.seller_avatar_url ||
          null,

        sellerName:
          row.seller_name ||
          null,

        listingId:
          row.listing_id ||
          null,

        listingTitle:
          row.listing_title ||
          null,

        listingPrice:
          row.listing_price ||
          null,

        lastMessage:
          row.last_message ||
          "",

        unread:
          Number(
            row.business_unread ||
            0
          ),

        userTyping:
          Boolean(
            row.user_typing
          ),

        businessTyping:
          Boolean(
            row.business_typing
          ),

        userLastSeen:
          row.user_last_seen ||
          null,

        businessLastSeen:
          row.business_last_seen ||
          null,

        userInChat:
          Boolean(
            row.user_in_chat
          ),

        businessInChat:
          Boolean(
            row.business_in_chat
          ),

        updatedAt:
          row.updated_at ||
          null,

        archivedBy:
          Array.isArray(
            row.archived_by
          )
            ? row.archived_by
            : [],
      }));

    return res.json({
      ok: true,
      chats,
      count:
        chats.length,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][CHATS_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_CHATS_LOAD_FAILED",
    });
  }
});


/*
 * Web business chat presence.
 *
 * The browser uses the same `chats` presence fields
 * as the mobile application:
 *
 * business_typing
 * business_last_seen
 * business_in_chat
 */
app.patch(
  "/api/business/chats/:chatId/presence",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    const chatId =
      String(
        req.params?.chatId || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!chatId) {
      return res.status(400).json({
        ok: false,
        error:
          "CHAT_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      const {
        data: chat,
        error: chatError,
      } = await supabase
        .from("chats")
        .select(
          "id,business_owner_id"
        )
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        )
        .maybeSingle();

      if (chatError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][PRESENCE_LOOKUP_ERROR]",
          {
            userId,
            chatId,
            code:
              chatError.code || null,
            message:
              chatError.message || null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CHAT_LOOKUP_FAILED",
        });
      }

      if (!chat) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CHAT_NOT_FOUND",
        });
      }

      const patch = {
        business_last_seen:
          new Date().toISOString(),
      };

      if (
        typeof req.body?.typing ===
        "boolean"
      ) {
        patch.business_typing =
          req.body.typing;
      }

      if (
        typeof req.body?.inChat ===
        "boolean"
      ) {
        patch.business_in_chat =
          req.body.inChat;
      }

      const {
        data: updated,
        error: updateError,
      } = await supabase
        .from("chats")
        .update(patch)
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        )
        .select(
          "id,business_typing,business_last_seen,business_in_chat"
        )
        .maybeSingle();

      if (updateError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][PRESENCE_UPDATE_ERROR]",
          {
            userId,
            chatId,
            code:
              updateError.code || null,
            message:
              updateError.message || null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CHAT_PRESENCE_UPDATE_FAILED",
        });
      }

      return res.json({
        ok: true,

        presence: {
          businessTyping:
            Boolean(
              updated?.business_typing
            ),

          businessLastSeen:
            updated?.business_last_seen ||
            null,

          businessInChat:
            Boolean(
              updated?.business_in_chat
            ),
        },
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][PRESENCE_FATAL]",
        {
          userId,
          chatId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CHAT_PRESENCE_FAILED",
      });
    }
  }
);


app.get(
  "/api/business/chats/:chatId/messages",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    const chatId =
      String(
        req.params?.chatId || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!chatId) {
      return res.status(400).json({
        ok: false,
        error:
          "CHAT_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      const {
        data: chat,
        error: chatError,
      } = await supabase
        .from("chats")
        .select("*")
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        )
        .maybeSingle();

      if (chatError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CHAT_LOOKUP_FAILED",
        });
      }

      if (!chat) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CHAT_NOT_FOUND",
        });
      }

      const {
        data: rows,
        error: messagesError,
      } = await supabase
        .from("chat_messages")
        .select("*")
        .eq(
          "chat_id",
          chatId
        )
        .order(
          "created_at",
          {
            ascending: true,
          }
        )
        .limit(1000);

      if (messagesError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][MESSAGES_LOAD_ERROR]",
          {
            userId,
            chatId,
            code:
              messagesError.code ||
              null,
            message:
              messagesError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_MESSAGES_LOAD_FAILED",
        });
      }

      const messages =
        (
          Array.isArray(rows)
            ? rows
            : []
        )
          .filter((row) => {
            if (
              row?.deleted_for_everyone ===
              true
            ) {
              return false;
            }

            const hiddenFor =
              Array.isArray(
                row?.hidden_for
              )
                ? row.hidden_for.map(
                    String
                  )
                : [];

            return !hiddenFor.includes(
              userId
            );
          })
          .map((row) => ({
            id:
              row.id,

            chatId:
              row.chat_id,

            senderId:
              row.sender_id,

            senderRole:
              row.sender_role ||
              null,

            text:
              row.text ||
              "",

            attachments:
              Array.isArray(
                row.attachments
              )
                ? row.attachments
                : [],

            status:
              row.status ||
              "sent",

            deliveredAt:
              row.delivered_at ||
              null,

            readAt:
              row.read_at ||
              null,

            createdAt:
              row.created_at ||
              null,
          }));

      return res.json({
        ok: true,

        chat: {
          id:
            chat.id,

          userId:
            chat.user_id ||
            null,

          userName:
            chat.user_name ||
            "Клиент AUTODEAR",

          userPhone:
            chat.user_phone ||
            null,

          userAvatarUrl:
            chat.user_avatar_url ||
            null,

          listingTitle:
            chat.listing_title ||
            null,

          chatType:
            chat.chat_type ||
            "service",
        },

        messages,
        count:
          messages.length,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][MESSAGES_FATAL]",
        {
          userId,
          chatId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_MESSAGES_LOAD_FAILED",
      });
    }
  }
);


app.post(
  "/api/business/chats/:chatId/messages",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    const chatId =
      String(
        req.params?.chatId || ""
      ).trim();

    const text =
      String(
        req.body?.text || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!chatId) {
      return res.status(400).json({
        ok: false,
        error:
          "CHAT_ID_REQUIRED",
      });
    }

    if (!text) {
      return res.status(400).json({
        ok: false,
        error:
          "MESSAGE_TEXT_REQUIRED",
      });
    }

    if (text.length > 10000) {
      return res.status(400).json({
        ok: false,
        error:
          "MESSAGE_TEXT_TOO_LONG",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      const {
        data: chat,
        error: chatError,
      } = await supabase
        .from("chats")
        .select("*")
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        )
        .maybeSingle();

      if (chatError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CHAT_LOOKUP_FAILED",
        });
      }

      if (!chat) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CHAT_NOT_FOUND",
        });
      }

      const now =
        new Date().toISOString();

      const messageId =
        `web_${Date.now()}_${Math.random()
          .toString(36)
          .slice(2, 10)}`;

      const {
        data: message,
        error: insertError,
      } = await supabase
        .from("chat_messages")
        .insert({
          id:
            messageId,

          chat_id:
            chatId,

          sender_id:
            userId,

          sender_role:
            "business",

          text,

          attachments:
            [],

          status:
            "sent",

          created_at:
            now,
        })
        .select("*")
        .single();

      if (insertError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][MESSAGE_SEND_ERROR]",
          {
            userId,
            chatId,
            code:
              insertError.code ||
              null,
            message:
              insertError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_MESSAGE_SEND_FAILED",
        });
      }

      const {
        error: chatUpdateError,
      } = await supabase
        .from("chats")
        .update({
          last_message:
            text,

          updated_at:
            now,

          user_unread:
            1,

          business_unread:
            0,

          unread:
            1,
        })
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        );

      if (chatUpdateError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][MESSAGE_CHAT_UPDATE_ERROR]",
          {
            userId,
            chatId,
            code:
              chatUpdateError.code ||
              null,
            message:
              chatUpdateError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_MESSAGE_CHAT_UPDATE_FAILED",
        });
      }

      return res.json({
        ok: true,

        message: {
          id:
            message.id,

          chatId:
            message.chat_id,

          senderId:
            message.sender_id,

          senderRole:
            message.sender_role,

          text:
            message.text,

          attachments:
            Array.isArray(
              message.attachments
            )
              ? message.attachments
              : [],

          status:
            message.status ||
            "sent",

          createdAt:
            message.created_at ||
            now,
        },
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][MESSAGE_SEND_FATAL]",
        {
          userId,
          chatId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_MESSAGE_SEND_FAILED",
      });
    }
  }
);


app.post(
  "/api/business/chats/:chatId/read",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    const chatId =
      String(
        req.params?.chatId || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!chatId) {
      return res.status(400).json({
        ok: false,
        error:
          "CHAT_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    try {
      const {
        data: chat,
        error: chatError,
      } = await supabase
        .from("chats")
        .select(
          "id,business_owner_id"
        )
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        )
        .maybeSingle();

      if (chatError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CHAT_LOOKUP_FAILED",
        });
      }

      if (!chat) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CHAT_NOT_FOUND",
        });
      }

      const now =
        new Date().toISOString();

      const {
        error: messagesError,
      } = await supabase
        .from("chat_messages")
        .update({
          status:
            "read",

          delivered_at:
            now,

          read_at:
            now,
        })
        .eq(
          "chat_id",
          chatId
        )
        .neq(
          "sender_id",
          userId
        );

      if (messagesError) {
        console.error(
          "[AUTODEAR][WEB_BUSINESS][MESSAGE_READ_ERROR]",
          messagesError
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_MESSAGES_READ_FAILED",
        });
      }

      const {
        error: chatUpdateError,
      } = await supabase
        .from("chats")
        .update({
          business_unread:
            0,
        })
        .eq(
          "id",
          chatId
        )
        .eq(
          "business_owner_id",
          userId
        );

      if (chatUpdateError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CHAT_READ_FAILED",
        });
      }

      return res.json({
        ok: true,
        chatId,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][CHAT_READ_FATAL]",
        {
          userId,
          chatId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CHAT_READ_FAILED",
      });
    }
  }
);


app.get("/api/business/signals", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * Browser never supplies business ids.
     * Resolve every business from the
     * authenticated Supabase owner first.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,owner_id,name,legal_name"
      )
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SIGNALS_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    if (!ownedStations.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const stationIds =
      ownedStations
        .map(
          (station) =>
            String(
              station?.id || ""
            ).trim()
        )
        .filter(Boolean);

    /*
     * New client requests:
     *
     * A new AUTODEAR request lives in
     * business_requests until the business
     * confirms it.
     *
     * Only after confirmation does the mobile
     * bridge create business_bookings.
     *
     * Therefore the "Записи" badge must count
     * NEW requests, not calendar bookings.
     */
    const bookingsPromise =
      supabase
        .from("business_requests")
        .select(
          "id",
          {
            count: "exact",
            head: true,
          }
        )
        .in(
          "business_id",
          stationIds
        )
        .eq(
          "status",
          "new"
        );

    /*
     * Unread business chats:
     * chats use business_owner_id = auth user id.
     *
     * We count conversations requiring attention,
     * not the number of individual messages.
     */
    const messagesPromise =
      supabase
        .from("chats")
        .select(
          "id",
          {
            count: "exact",
            head: true,
          }
        )
        .eq(
          "business_owner_id",
          userId
        )
        .gt(
          "business_unread",
          0
        );

    /*
     * Business notifications:
     * recipient_id is the concrete station/business id.
     *
     * Global business notifications with recipient_id NULL
     * are intentionally NOT included here because they are
     * not tied to a specific authenticated business yet.
     */
    /*
     * New business reviews are stored as
     * dedicated unread notification events.
     *
     * Keep them separate from the generic
     * notifications counter so one review
     * does not light up two menu badges.
     */
    const reviewsPromise =
      supabase
        .from("notifications")
        .select(
          "id",
          {
            count: "exact",
            head: true,
          }
        )
        .eq(
          "recipient_role",
          "business"
        )
        .eq(
          "is_read",
          false
        )
        .eq(
          "type",
          "business_new_review"
        )
        .in(
          "recipient_id",
          stationIds
        );

    const notificationsPromise =
      supabase
        .from("notifications")
        .select(
          "id",
          {
            count: "exact",
            head: true,
          }
        )
        .eq(
          "recipient_role",
          "business"
        )
        .eq(
          "is_read",
          false
        )
        .neq(
          "type",
          "business_new_review"
        )
        .in(
          "recipient_id",
          stationIds
        );

    const [
      bookingsResult,
      messagesResult,
      reviewsResult,
      notificationsResult,
    ] = await Promise.all([
      bookingsPromise,
      messagesPromise,
      reviewsPromise,
      notificationsPromise,
    ]);

    if (bookingsResult.error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SIGNALS_BOOKINGS_ERROR]",
        {
          userId,
          stationIds,
          code:
            bookingsResult.error.code ||
            null,
          message:
            bookingsResult.error.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_SIGNALS_BOOKINGS_FAILED",
      });
    }

    if (messagesResult.error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SIGNALS_MESSAGES_ERROR]",
        {
          userId,
          code:
            messagesResult.error.code ||
            null,
          message:
            messagesResult.error.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_SIGNALS_MESSAGES_FAILED",
      });
    }

    if (reviewsResult.error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SIGNALS_REVIEWS_ERROR]",
        {
          userId,
          stationIds,
          code:
            reviewsResult.error.code ||
            null,
          message:
            reviewsResult.error.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_SIGNALS_REVIEWS_FAILED",
      });
    }

    if (notificationsResult.error) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][SIGNALS_NOTIFICATIONS_ERROR]",
        {
          userId,
          stationIds,
          code:
            notificationsResult.error.code ||
            null,
          message:
            notificationsResult.error.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_SIGNALS_NOTIFICATIONS_FAILED",
      });
    }

    const signals = {
      bookings:
        Number(
          bookingsResult.count ||
          0
        ),

      messages:
        Number(
          messagesResult.count ||
          0
        ),

      reviews:
        Number(
          reviewsResult.count ||
          0
        ),

      notifications:
        Number(
          notificationsResult.count ||
          0
        ),
    };

    return res.json({
      ok: true,

      signals,

      total:
        signals.bookings +
        signals.messages +
        signals.reviews +
        signals.notifications,

      businesses:
        ownedStations.map(
          (station) => ({
            id:
              station.id,

            name:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",
          })
        ),
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][SIGNALS_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_SIGNALS_FAILED",
    });
  }
});



/*
 * AUTODEAR WEB BUSINESS REVENUE
 *
 * Источник истины:
 * public.business_revenue_entries
 *
 * Безопасность:
 * браузер не выбирает произвольный business_id.
 * Сначала определяем станции текущего пользователя.
 */

app.get("/api/business/revenue", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const userId =
    String(
      authResult?.user?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,name,legal_name"
      )
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVENUE_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code || null,
          message:
            stationsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    if (!ownedStations.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const stationIds =
      ownedStations
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    const {
      data: entries,
      error: entriesError,
    } = await supabase
      .from("business_revenue_entries")
      .select("*")
      .in(
        "business_id",
        stationIds
      )
      .order(
        "earned_at",
        {
          ascending: false,
        }
      )
      .limit(1000);

    if (entriesError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVENUE_LOAD_ERROR]",
        {
          userId,
          stationIds,
          code:
            entriesError.code || null,
          message:
            entriesError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REVENUE_LOAD_FAILED",
      });
    }

    const rows =
      Array.isArray(entries)
        ? entries
        : [];

    const now =
      new Date();

    const localDateKey =
      (value) => {
        const d =
          new Date(value);

        if (
          Number.isNaN(
            d.getTime()
          )
        ) {
          return "";
        }

        const year =
          d.getUTCFullYear();

        const month =
          String(
            d.getUTCMonth() + 1
          ).padStart(2, "0");

        const day =
          String(
            d.getUTCDate()
          ).padStart(2, "0");

        return `${year}-${month}-${day}`;
      };

    const todayKey =
      localDateKey(now);

    const monthKey =
      todayKey.slice(0, 7);

    let totalKopecks = 0;
    let todayKopecks = 0;
    let monthKopecks = 0;
    let autodearKopecks = 0;
    let manualKopecks = 0;

    for (const row of rows) {
      const amount =
        Number(
          row?.amount_kopecks ||
          0
        );

      totalKopecks += amount;

      const earnedKey =
        localDateKey(
          row?.earned_at
        );

      if (
        earnedKey ===
        todayKey
      ) {
        todayKopecks +=
          amount;
      }

      if (
        earnedKey.startsWith(
          monthKey
        )
      ) {
        monthKopecks +=
          amount;
      }

      if (
        row?.source ===
        "autodear"
      ) {
        autodearKopecks +=
          amount;
      } else {
        manualKopecks +=
          amount;
      }
    }

    return res.json({
      ok: true,

      businesses:
        ownedStations.map(
          (station) => ({
            id:
              station.id,

            name:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",
          })
        ),

      summary: {
        totalKopecks,
        todayKopecks,
        monthKopecks,
        autodearKopecks,
        manualKopecks,
        operations:
          rows.length,
      },

      entries:
        rows.map(
          (row) => ({
            id:
              row.id,

            businessId:
              row.business_id,

            bookingId:
              row.booking_id ||
              null,

            source:
              row.source ||
              "manual",

            customerId:
              row.customer_id ||
              null,

            customerName:
              row.customer_name ||
              "Клиент",

            service:
              row.service ||
              "",

            car:
              row.car ||
              "",

            amountKopecks:
              Number(
                row.amount_kopecks ||
                0
              ),

            earnedAt:
              row.earned_at ||
              null,

            note:
              row.note ||
              "",

            createdAt:
              row.created_at ||
              null,

            updatedAt:
              row.updated_at ||
              null,
          })
        ),
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REVENUE_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_REVENUE_FAILED",
    });
  }
});


app.post("/api/business/revenue", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const userId =
    String(
      authResult?.user?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  const bookingId =
    String(
      req.body?.bookingId || ""
    ).trim();

  const requestedBusinessId =
    String(
      req.body?.businessId || ""
    ).trim();

  const amountKopecks =
    Number(
      req.body?.amountKopecks
    );

  const manualSource =
    String(
      req.body?.source ||
      "manual"
    )
      .trim()
      .toLowerCase();

  const customerName =
    String(
      req.body?.customerName ||
      ""
    ).trim();

  const service =
    String(
      req.body?.service ||
      ""
    ).trim();

  const car =
    String(
      req.body?.car ||
      ""
    ).trim();

  const note =
    String(
      req.body?.note ||
      ""
    ).trim();

  if (
    !Number.isInteger(
      amountKopecks
    ) ||
    amountKopecks <= 0
  ) {
    return res.status(400).json({
      ok: false,
      error:
        "REVENUE_AMOUNT_INVALID",
    });
  }

  try {
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("id")
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const stationIds =
      (
        Array.isArray(stations)
          ? stations
          : []
      )
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    let businessId = "";
    let source = "manual";
    let customerId = null;
    let finalCustomerName =
      customerName;
    let finalService =
      service;
    let finalCar =
      car;

    if (bookingId) {
      const {
        data: booking,
        error: bookingError,
      } = await supabase
        .from("business_bookings")
        .select("*")
        .eq(
          "id",
          bookingId
        )
        .in(
          "business_id",
          stationIds
        )
        .maybeSingle();

      if (bookingError) {
        return res.status(500).json({
          ok: false,
          error:
            "BOOKING_LOOKUP_FAILED",
        });
      }

      if (!booking) {
        return res.status(404).json({
          ok: false,
          error:
            "BOOKING_NOT_FOUND",
        });
      }

      if (
        booking.status !==
        "completed"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BOOKING_NOT_COMPLETED",
        });
      }

      businessId =
        String(
          booking.business_id
        );

      source =
        booking.source ===
        "autodear"
          ? "autodear"
          : "manual";

      customerId =
        booking.customer_id ||
        null;

      finalCustomerName =
        booking.customer_name ||
        customerName ||
        "";

      finalService =
        booking.service ||
        service ||
        "";

      finalCar =
        booking.car ||
        car ||
        "";

    } else {
      if (
        !stationIds.includes(
          requestedBusinessId
        )
      ) {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_ACCESS_REQUIRED",
        });
      }

      if (
        manualSource !==
        "manual"
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "REVENUE_SOURCE_INVALID",
        });
      }

      businessId =
        requestedBusinessId;

      source =
        "manual";
    }

    const now =
      new Date().toISOString();

    const entryId =
      `revenue_${crypto.randomUUID()}`;

    const {
      data: inserted,
      error: insertError,
    } = await supabase
      .from("business_revenue_entries")
      .insert({
        id:
          entryId,

        business_id:
          businessId,

        booking_id:
          bookingId ||
          null,

        source,

        customer_id:
          customerId,

        customer_name:
          finalCustomerName,

        service:
          finalService,

        car:
          finalCar,

        amount_kopecks:
          amountKopecks,

        earned_at:
          now,

        note,

        created_by:
          userId,

        created_at:
          now,

        updated_at:
          now,
      })
      .select("*")
      .single();

    if (insertError) {
      const duplicate =
        insertError.code ===
        "23505";

      if (duplicate) {
        return res.status(409).json({
          ok: false,
          error:
            "REVENUE_ALREADY_RECORDED",
        });
      }

      console.error(
        "[AUTODEAR][WEB_BUSINESS][REVENUE_CREATE_ERROR]",
        {
          userId,
          bookingId:
            bookingId ||
            null,
          code:
            insertError.code ||
            null,
          message:
            insertError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REVENUE_CREATE_FAILED",
      });
    }

    return res.status(201).json({
      ok: true,

      entry: {
        id:
          inserted.id,

        businessId:
          inserted.business_id,

        bookingId:
          inserted.booking_id ||
          null,

        source:
          inserted.source,

        customerName:
          inserted.customer_name ||
          "",

        service:
          inserted.service ||
          "",

        car:
          inserted.car ||
          "",

        amountKopecks:
          Number(
            inserted.amount_kopecks ||
            0
          ),

        earnedAt:
          inserted.earned_at ||
          null,

        note:
          inserted.note ||
          "",
      },
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REVENUE_CREATE_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_REVENUE_CREATE_FAILED",
    });
  }
});


/*
 * WEB BUSINESS — CLIENT REQUESTS
 *
 * Returns AUTODEAR client requests belonging only
 * to stations owned by the authenticated user.
 *
 * SECURITY:
 * The browser does not supply business_id.
 * Station ids are resolved from auth user -> stations.
 */
app.get("/api/business/requests", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,owner_id,name,legal_name"
      )
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REQUESTS_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code || null,
          message:
            stationsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    if (!ownedStations.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const stationIds =
      ownedStations
        .map(
          (station) =>
            String(
              station?.id || ""
            ).trim()
        )
        .filter(Boolean);

    const {
      data: requests,
      error: requestsError,
    } = await supabase
      .from("business_requests")
      .select("*")
      .in(
        "business_id",
        stationIds
      )
      .order(
        "created_at",
        {
          ascending: false,
        }
      );

    if (requestsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REQUESTS_ERROR]",
        {
          userId,
          stationIds,
          code:
            requestsError.code || null,
          message:
            requestsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REQUESTS_LOAD_FAILED",
      });
    }

    const rows =
      Array.isArray(requests)
        ? requests
        : [];

    return res.json({
      ok: true,

      businesses:
        ownedStations.map(
          (station) => ({
            id:
              station.id,
            name:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",
          })
        ),

      requests:
        rows.map(
          (request) => ({
            id:
              request.id,

            businessId:
              request.business_id,

            stationId:
              request.station_id ||
              request.business_id,

            businessName:
              request.business_name ||
              "",

            customerId:
              request.customer_id ||
              "",

            customerName:
              request.customer_name ||
              "Клиент AUTODEAR",

            customerPhone:
              request.customer_phone ||
              "",

            car:
              request.car ||
              "",

            carYear:
              request.car_year ||
              "",

            plate:
              request.plate ||
              "",

            vin:
              request.vin ||
              "",

            service:
              request.service ||
              "",

            serviceCategory:
              request.service_category ||
              "",

            serviceReason:
              request.service_reason ||
              "",

            date:
              request.date ||
              "",

            time:
              request.time ||
              "",

            comment:
              request.comment ||
              "",

            status:
              request.status ||
              "new",

            createdAt:
              request.created_at ||
              null,
          })
        ),
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REQUESTS_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_REQUESTS_LOAD_FAILED",
    });
  }
});



/*
 * WEB BUSINESS — CONFIRM CLIENT REQUEST
 * 20260825
 *
 * business_requests:
 *   new -> confirmed
 *
 * Confirmation also creates exactly one
 * business_bookings row for the request.
 *
 * SECURITY:
 * - browser never chooses business_id;
 * - authenticated user must own the station;
 * - request must belong to that station.
 *
 * IDEMPOTENCY:
 * request_id links the request to its calendar
 * booking. Repeated confirmation reuses the
 * existing booking instead of creating a duplicate.
 */

/*
 * WEB BUSINESS — CANCEL INCOMING REQUEST
 *
 * Входящая заявка ещё не является business_booking.
 * Поэтому отменяем её непосредственно в
 * business_requests.
 *
 * В модели мобильного приложения отмена бизнесом
 * соответствует status = "rejected".
 */
app.patch("/api/business/requests/:id/cancel", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const userId =
    String(
      authResult?.user?.id || ""
    ).trim();

  const requestId =
    String(
      req.params?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!requestId) {
    return res.status(400).json({
      ok: false,
      error:
        "REQUEST_ID_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("id")
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const stationIds =
      (
        Array.isArray(stations)
          ? stations
          : []
      )
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const {
      data: request,
      error: requestError,
    } = await supabase
      .from("business_requests")
      .select(
        "id,business_id,status"
      )
      .eq(
        "id",
        requestId
      )
      .in(
        "business_id",
        stationIds
      )
      .maybeSingle();

    if (requestError) {
      return res.status(500).json({
        ok: false,
        error:
          "REQUEST_LOOKUP_FAILED",
      });
    }

    if (!request) {
      return res.status(404).json({
        ok: false,
        error:
          "REQUEST_NOT_FOUND",
      });
    }

    if (
      request.status !== "new" &&
      request.status !== "rescheduled"
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "REQUEST_STATUS_INVALID",
      });
    }

    const {
      data: updatedRequest,
      error: updateError,
    } = await supabase
      .from("business_requests")
      .update({
        status: "rejected",
        updated_at:
          new Date().toISOString(),
      })
      .eq(
        "id",
        requestId
      )
      .in(
        "business_id",
        stationIds
      )
      .select("*")
      .single();

    if (
      updateError ||
      !updatedRequest
    ) {
      return res.status(500).json({
        ok: false,
        error:
          "REQUEST_CANCEL_FAILED",
      });
    }

    return res.json({
      ok: true,
      request: updatedRequest,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REQUEST_CANCEL]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        "REQUEST_CANCEL_FAILED",
    });
  }
});


app.patch("/api/business/requests/:id/confirm", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  const requestId =
    String(
      req.params?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!requestId) {
    return res.status(400).json({
      ok: false,
      error:
        "REQUEST_ID_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * Resolve stations from authenticated owner.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("id")
      .eq(
        "owner_id",
        userId
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code || null,
          message:
            stationsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const stationIds =
      (
        Array.isArray(stations)
          ? stations
          : []
      )
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    /*
     * The request itself determines the station.
     */
    const {
      data: request,
      error: requestError,
    } = await supabase
      .from("business_requests")
      .select("*")
      .eq(
        "id",
        requestId
      )
      .in(
        "business_id",
        stationIds
      )
      .maybeSingle();

    if (requestError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_LOOKUP_ERROR]",
        {
          userId,
          requestId,
          code:
            requestError.code || null,
          message:
            requestError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REQUEST_LOOKUP_FAILED",
      });
    }

    if (!request) {
      return res.status(404).json({
        ok: false,
        error:
          "BUSINESS_REQUEST_NOT_FOUND",
      });
    }

    const businessId =
      String(
        request.station_id ||
        request.business_id ||
        ""
      ).trim();

    if (
      !businessId ||
      !stationIds.includes(
        businessId
      )
    ) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    /*
     * First check whether this request already has
     * a calendar booking.
     */
    const {
      data: existingBooking,
      error: existingBookingError,
    } = await supabase
      .from("business_bookings")
      .select("*")
      .eq(
        "request_id",
        requestId
      )
      .in(
        "business_id",
        stationIds
      )
      .maybeSingle();

    if (existingBookingError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_BOOKING_LOOKUP_ERROR]",
        {
          userId,
          requestId,
          code:
            existingBookingError.code ||
            null,
          message:
            existingBookingError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BOOKING_LOOKUP_FAILED",
      });
    }

    let booking =
      existingBooking || null;

    /*
     * Create calendar booking only once.
     */
    if (!booking) {
      const now =
        new Date().toISOString();

      const bookingId =
        `booking_${Date.now()}_${Math.random()
          .toString(36)
          .slice(2, 10)}`;

      const bookingDate =
        String(
          request.date || ""
        )
          .trim()
          .slice(0, 10);

      const startTime =
        String(
          request.time || ""
        )
          .trim()
          .slice(0, 5);

      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(
          bookingDate
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_DATE_INVALID",
        });
      }

      if (
        !/^\d{2}:\d{2}$/.test(
          startTime
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_TIME_INVALID",
        });
      }

      const {
        data: createdBooking,
        error: createBookingError,
      } = await supabase
        .from("business_bookings")
        .insert({
          id:
            bookingId,

          business_id:
            businessId,

          request_id:
            requestId,

          customer_id:
            request.customer_id ||
            null,

          customer_name:
            request.customer_name ||
            "Клиент AUTODEAR",

          customer_phone:
            "",

          car:
            request.car ||
            "",

          plate:
            "",

          vin:
            request.vin ||
            "",

          service:
            request.service ||
            "",

          comment:
            request.comment ||
            "",

          booking_date:
            bookingDate,

          start_time:
            startTime,

          duration_minutes:
            60,

          post_number:
            1,

          source:
            "autodear",

          status:
            "confirmed",

          customer_confirmation_status:
            "confirmed",

          customer_confirmed_at:
            now,

          created_by:
            request.customer_id ||
            null,

          updated_at:
            now,
        })
        .select("*")
        .single();

      if (createBookingError) {
        const isConflict =
          createBookingError.code ===
            "23P01" ||
          String(
            createBookingError.message ||
            ""
          ).includes(
            "business_bookings_no_overlap"
          );

        if (isConflict) {
          return res.status(409).json({
            ok: false,
            error:
              "BOOKING_CONFLICT",
          });
        }

        /*
         * If request_id is protected by UNIQUE,
         * another confirmation may have created
         * the booking between lookup and insert.
         */
        if (
          createBookingError.code ===
          "23505"
        ) {
          const {
            data: duplicateBooking,
            error: duplicateLookupError,
          } = await supabase
            .from("business_bookings")
            .select("*")
            .eq(
              "request_id",
              requestId
            )
            .in(
              "business_id",
              stationIds
            )
            .maybeSingle();

          if (
            !duplicateLookupError &&
            duplicateBooking
          ) {
            booking =
              duplicateBooking;
          } else {
            console.error(
              "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_DUPLICATE_LOOKUP_ERROR]",
              {
                userId,
                requestId,
                createCode:
                  createBookingError.code ||
                  null,
                createMessage:
                  createBookingError.message ||
                  null,
              }
            );

            return res.status(500).json({
              ok: false,
              error:
                "BOOKING_CREATE_FAILED",
            });
          }
        } else {
          console.error(
            "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_BOOKING_CREATE_ERROR]",
            {
              userId,
              requestId,
              businessId,
              code:
                createBookingError.code ||
                null,
              message:
                createBookingError.message ||
                null,
            }
          );

          return res.status(500).json({
            ok: false,
            error:
              "BOOKING_CREATE_FAILED",
          });
        }
      } else {
        booking =
          createdBooking;
      }
    }

    /*
     * Calendar booking exists now.
     * Only now may the request become confirmed.
     */
    const {
      data: updatedRequest,
      error: requestUpdateError,
    } = await supabase
      .from("business_requests")
      .update({
        status:
          "confirmed",
        updated_at:
          new Date().toISOString(),
      })
      .eq(
        "id",
        requestId
      )
      .in(
        "business_id",
        stationIds
      )
      .select("*")
      .single();

    if (requestUpdateError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_UPDATE_ERROR]",
        {
          userId,
          requestId,
          code:
            requestUpdateError.code ||
            null,
          message:
            requestUpdateError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_REQUEST_UPDATE_FAILED",
      });
    }

    console.log(
      "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRMED]",
      {
        userId,
        requestId,
        businessId,
        bookingId:
          booking?.id || null,
      }
    );

    return res.json({
      ok: true,

      request: {
        id:
          updatedRequest.id,
        status:
          updatedRequest.status,
        businessId:
          updatedRequest.business_id,
      },

      booking: {
        id:
          booking?.id || null,

        businessId:
          booking?.business_id ||
          businessId,

        requestId:
          booking?.request_id ||
          requestId,

        customerName:
          booking?.customer_name ||
          request.customer_name ||
          "Клиент AUTODEAR",

        service:
          booking?.service ||
          request.service ||
          "",

        date:
          booking?.booking_date ||
          request.date ||
          "",

        startTime:
          booking?.start_time ||
          request.time ||
          "",

        source:
          booking?.source ||
          "autodear",

        status:
          booking?.status ||
          "confirmed",
      },
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][REQUEST_CONFIRM_FATAL]",
      {
        userId,
        requestId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_REQUEST_CONFIRM_FAILED",
    });
  }
});


app.get("/api/business/bookings", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * SECURITY:
     * The browser never chooses business_id.
     * We first resolve stations owned by the
     * authenticated Supabase user.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("id,owner_id,name,legal_name")
      .eq("owner_id", userId);

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][BOOKINGS_STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code || null,
          message:
            stationsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    if (!ownedStations.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const stationIds =
      ownedStations
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    const {
      data: bookings,
      error: bookingsError,
    } = await supabase
      .from("business_bookings")
      .select("*")
      .in(
        "business_id",
        stationIds
      )
      .order(
        "booking_date",
        {
          ascending: true,
        }
      )
      .order(
        "start_time",
        {
          ascending: true,
        }
      );

    if (bookingsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][BOOKINGS_ERROR]",
        {
          userId,
          stationIds,
          code:
            bookingsError.code || null,
          message:
            bookingsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_BOOKINGS_LOAD_FAILED",
      });
    }

    const rows =
      Array.isArray(bookings)
        ? bookings
        : [];

    return res.json({
      ok: true,

      businesses:
        ownedStations.map(
          (station) => ({
            id:
              station.id,
            name:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",
          })
        ),

      bookings:
        rows.map(
          (booking) => ({
            id:
              booking.id,

            businessId:
              booking.business_id,

            requestId:
              booking.request_id ||
              null,

            customerId:
              booking.customer_id ||
              null,

            customerName:
              booking.customer_name ||
              "Клиент AUTODEAR",

            customerPhone:
              booking.customer_phone ||
              null,

            car:
              booking.car ||
              null,

            plate:
              booking.plate ||
              null,

            vin:
              booking.vin ||
              null,

            service:
              booking.service ||
              null,

            comment:
              booking.comment ||
              null,

            date:
              booking.booking_date ||
              null,

            startTime:
              booking.start_time ||
              null,

            durationMinutes:
              Number(
                booking.duration_minutes ||
                60
              ),

            postNumber:
              Number(
                booking.post_number ||
                1
              ),

            source:
              booking.source ||
              null,

            status:
              booking.status ||
              "confirmed",

            customerConfirmationStatus:
              booking.customer_confirmation_status ||
              null,

            createdAt:
              booking.created_at ||
              null,

            updatedAt:
              booking.updated_at ||
              null,
          })
        ),

      count:
        rows.length,
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][BOOKINGS_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_BOOKINGS_FAILED",
    });
  }
});



app.patch("/api/business/bookings/:id", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  const bookingId =
    String(
      req.params?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!bookingId) {
    return res.status(400).json({
      ok: false,
      error:
        "BOOKING_ID_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  const allowedStatuses =
    new Set([
      "new",
      "confirmed",
      "in_progress",
      "completed",
      "cancelled",
    ]);

  try {
    /*
     * SECURITY:
     * The authenticated user may update
     * bookings only for stations they own.
     */
    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select("id")
      .eq("owner_id", userId);

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][BOOKING_PATCH_STATIONS_ERROR]",
        stationsError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_LOOKUP_FAILED",
      });
    }

    const stationIds =
      (
        Array.isArray(stations)
          ? stations
          : []
      )
        .map((station) =>
          String(
            station?.id || ""
          ).trim()
        )
        .filter(Boolean);

    if (!stationIds.length) {
      return res.status(403).json({
        ok: false,
        error:
          "BUSINESS_ACCESS_REQUIRED",
      });
    }

    const {
      data: current,
      error: currentError,
    } = await supabase
      .from("business_bookings")
      .select("*")
      .eq("id", bookingId)
      .in(
        "business_id",
        stationIds
      )
      .maybeSingle();

    if (currentError) {
      console.error(
        "[AUTODEAR][WEB_BUSINESS][BOOKING_LOOKUP_ERROR]",
        currentError
      );

      return res.status(500).json({
        ok: false,
        error:
          "BOOKING_LOOKUP_FAILED",
      });
    }

    if (!current) {
      return res.status(404).json({
        ok: false,
        error:
          "BOOKING_NOT_FOUND",
      });
    }

    const patch = {};

    if (
      req.body?.status != null
    ) {
      const status =
        String(
          req.body.status
        )
          .trim()
          .toLowerCase();

      if (
        !allowedStatuses.has(
          status
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_STATUS_INVALID",
        });
      }

      patch.status =
        status;
    }

    if (
      req.body?.date != null
    ) {
      const date =
        String(
          req.body.date
        )
          .trim()
          .slice(0, 10);

      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(
          date
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_DATE_INVALID",
        });
      }

      patch.booking_date =
        date;
    }

    if (
      req.body?.startTime != null
    ) {
      const startTime =
        String(
          req.body.startTime
        )
          .trim()
          .slice(0, 5);

      if (
        !/^\d{2}:\d{2}$/.test(
          startTime
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_TIME_INVALID",
        });
      }

      patch.start_time =
        startTime;
    }

    if (
      req.body?.durationMinutes != null
    ) {
      const durationMinutes =
        Number(
          req.body.durationMinutes
        );

      if (
        !Number.isFinite(
          durationMinutes
        ) ||
        durationMinutes < 15
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_DURATION_INVALID",
        });
      }

      patch.duration_minutes =
        Math.round(
          durationMinutes
        );
    }

    if (
      req.body?.postNumber != null
    ) {
      const postNumber =
        Number(
          req.body.postNumber
        );

      if (
        !Number.isInteger(
          postNumber
        ) ||
        postNumber < 1
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BOOKING_POST_INVALID",
        });
      }

      patch.post_number =
        postNumber;
    }

    if (
      !Object.keys(patch).length
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "BOOKING_PATCH_EMPTY",
      });
    }

    patch.updated_at =
      new Date().toISOString();

    const {
      data: updated,
      error: updateError,
    } = await supabase
      .from("business_bookings")
      .update(patch)
      .eq("id", bookingId)
      .in(
        "business_id",
        stationIds
      )
      .select("*")
      .single();

    if (updateError) {
      const isConflict =
        updateError.code ===
          "23P01" ||
        String(
          updateError.message || ""
        ).includes(
          "business_bookings_no_overlap"
        );

      if (isConflict) {
        return res.status(409).json({
          ok: false,
          error:
            "BOOKING_CONFLICT",
        });
      }

      console.error(
        "[AUTODEAR][WEB_BUSINESS][BOOKING_PATCH_ERROR]",
        {
          bookingId,
          userId,
          code:
            updateError.code ||
            null,
          message:
            updateError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BOOKING_UPDATE_FAILED",
      });
    }

    console.log(
      "[AUTODEAR][WEB_BUSINESS][BOOKING_UPDATED]",
      {
        userId,
        bookingId,
        status:
          updated?.status ||
          null,
      }
    );

    return res.json({
      ok: true,

      booking: {
        id:
          updated.id,

        businessId:
          updated.business_id,

        customerName:
          updated.customer_name ||
          "Клиент AUTODEAR",

        customerPhone:
          updated.customer_phone ||
          null,

        car:
          updated.car ||
          null,

        plate:
          updated.plate ||
          null,

        vin:
          updated.vin ||
          null,

        service:
          updated.service ||
          null,

        comment:
          updated.comment ||
          null,

        date:
          updated.booking_date ||
          null,

        startTime:
          updated.start_time ||
          null,

        durationMinutes:
          Number(
            updated.duration_minutes ||
            60
          ),

        postNumber:
          Number(
            updated.post_number ||
            1
          ),

        status:
          updated.status ||
          "confirmed",

        updatedAt:
          updated.updated_at ||
          null,
      },
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_BUSINESS][BOOKING_PATCH_FATAL]",
      {
        userId,
        bookingId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BOOKING_UPDATE_FAILED",
    });
  }
});





/*
 * ONE_AUTH_SECOND_WORKSPACE_V1
 *
 * Один Supabase Auth user может иметь:
 * - личный profile;
 * - business_account.
 *
 * Создание второго workspace НЕ создаёт
 * второго Supabase Auth пользователя.
 */

app.post(
  "/api/account/business-account",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const authUserId =
      String(
        authUser?.id || ""
      ).trim();

    if (!authUserId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
        message:
          "Необходимо войти в аккаунт.",
      });
    }

    if (!supabase) {
      return res.status(503).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
        message:
          "Сервис временно недоступен.",
      });
    }

    const businessType =
      String(
        req.body?.businessType ||
        "self"
      )
        .trim()
        .toLowerCase();

    const businessName =
      String(
        req.body?.businessName ||
        ""
      ).trim();

    const legalName =
      String(
        req.body?.legalName ||
        businessName
      ).trim();

    const phone =
      String(
        req.body?.phone ||
        ""
      ).trim();

    const email =
      String(
        req.body?.email ||
        ""
      )
        .trim()
        .toLowerCase();

    const city =
      String(
        req.body?.city ||
        ""
      ).trim();

    if (
      ![
        "self",
        "ip",
        "ooo",
      ].includes(
        businessType
      )
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "BUSINESS_TYPE_INVALID",
        message:
          "Некорректный тип бизнеса.",
      });
    }

    if (!businessName) {
      return res.status(400).json({
        ok: false,
        error:
          "BUSINESS_NAME_REQUIRED",
        message:
          "Укажите название бизнеса.",
      });
    }

    const selectFields = [
      "id",
      "auth_user_id",
      "business_type",
      "business_name",
      "legal_name",
      "inn",
      "ogrn",
      "phone",
      "email",
      "city",
      "avatar_url",
      "status",
      "created_at",
      "updated_at",
    ].join(",");

    try {
      /*
       * Endpoint идемпотентный.
       *
       * Это также позволяет безопасно повторить
       * запрос после сетевого обрыва.
       */
      const {
        data: existing,
        error: existingError,
      } = await supabase
        .from("business_accounts")
        .select(selectFields)
        .eq(
          "auth_user_id",
          authUserId
        )
        .limit(1)
        .maybeSingle();

      if (existingError) {
        throw existingError;
      }

      const toResponse =
        (row) => ({
          id:
            row?.id || null,

          ownerId:
            row?.auth_user_id ||
            authUserId,

          businessType:
            row?.business_type ||
            null,

          businessName:
            row?.business_name ||
            null,

          legalName:
            row?.legal_name ||
            null,

          phone:
            row?.phone ||
            null,

          email:
            row?.email ||
            null,

          city:
            row?.city ||
            null,

          avatarUrl:
            row?.avatar_url ||
            null,

          status:
            row?.status ||
            null,
        });

      if (existing?.id) {
        return res.status(200).json({
          ok: true,
          alreadyExists: true,
          businessAccount:
            toResponse(existing),
        });
      }

      const {
        data: created,
        error: createError,
      } = await supabase
        .from("business_accounts")
        .insert({
          auth_user_id:
            authUserId,

          business_type:
            businessType,

          business_name:
            businessName,

          legal_name:
            legalName || null,

          phone:
            phone || null,

          email:
            email || null,

          city:
            city || null,

          status:
            "active",

          updated_at:
            new Date().toISOString(),
        })
        .select(selectFields)
        .single();

      if (createError) {
        throw createError;
      }

      return res.status(201).json({
        ok: true,
        alreadyExists: false,
        businessAccount:
          toResponse(created),
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][ACCOUNT][CREATE_BUSINESS_ACCOUNT_ERROR]",
        {
          authUserId,
          code:
            error?.code ||
            null,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_ACCOUNT_CREATE_FAILED",
        message:
          "Не удалось создать бизнес-аккаунт.",
      });
    }
  }
);


app.post(
  "/api/account/personal-profile",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authUser =
      authResult?.user || null;

    const authUserId =
      String(
        authUser?.id || ""
      ).trim();

    if (!authUserId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
        message:
          "Необходимо войти в аккаунт.",
      });
    }

    if (!supabase) {
      return res.status(503).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
        message:
          "Сервис временно недоступен.",
      });
    }

    const name =
      String(
        req.body?.name ||
        ""
      ).trim();

    const phone =
      String(
        req.body?.phone ||
        ""
      ).trim();

    /*
     * PERSONAL_PHONE_NORMALIZED_DECLARATION_V1
     */
    const phoneNormalized =
      normalizeRuPhone(phone);

    const email =
      String(
        req.body?.email ||
        ""
      )
        .trim()
        .toLowerCase();

    const city =
      String(
        req.body?.city ||
        ""
      ).trim();

    if (!name) {
      return res.status(400).json({
        ok: false,
        error:
          "PERSONAL_NAME_REQUIRED",
        message:
          "Укажите имя.",
      });
    }

    if (!phone) {
      return res.status(400).json({
        ok: false,
        error:
          "PERSONAL_PHONE_REQUIRED",
        message:
          "Укажите телефон.",
      });
    }

    if (!phoneNormalized) {
      return res.status(400).json({
        ok: false,
        error:
          "PERSONAL_PHONE_INVALID",
        conflictField:
          "phone",
        message:
          "Укажите корректный номер телефона в формате +7.",
      });
    }

    if (!email) {
      return res.status(400).json({
        ok: false,
        error:
          "PERSONAL_EMAIL_REQUIRED",
        message:
          "Укажите email.",
      });
    }

    const profileFields = [
      "id",
      "auth_user_id",
      "name",
      "phone",
      "email",
      "role",
      "city",
      "avatar_url",
      "avatar_key",
      "created_at",
      "updated_at",
    ].join(",");

    try {
      let existingProfile =
        null;

      const {
        data: byAuth,
        error: byAuthError,
      } = await supabase
        .from("profiles")
        .select(profileFields)
        .eq(
          "auth_user_id",
          authUserId
        )
        .limit(1)
        .maybeSingle();

      if (byAuthError) {
        throw byAuthError;
      }

      existingProfile =
        byAuth || null;

      /*
       * Legacy compatibility:
       * старые profiles могли иметь Auth UUID
       * непосредственно в profiles.id.
       */
      if (!existingProfile) {
        const {
          data: byId,
          error: byIdError,
        } = await supabase
          .from("profiles")
          .select(profileFields)
          .eq(
            "id",
            authUserId
          )
          .limit(1)
          .maybeSingle();

        if (byIdError) {
          throw byIdError;
        }

        existingProfile =
          byId || null;
      }

      /*
       * PERSONAL_PHONE_NORMALIZED_GUARD_V1
       *
       * Проверяем канонический телефон до записи,
       * чтобы вернуть клиенту понятный 409.
       */
      const {
        data:
          phoneProfile,
        error:
          phoneLookupError,
      } = await supabase
        .from("profiles")
        .select(
          "id,auth_user_id,email,phone,phone_normalized"
        )
        .eq(
          "phone_normalized",
          phoneNormalized
        )
        .limit(1)
        .maybeSingle();

      if (phoneLookupError) {
        throw phoneLookupError;
      }

      const phoneBelongsToCurrentAuth =
        Boolean(
          phoneProfile &&
          (
            phoneProfile.id ===
              existingProfile?.id ||
            phoneProfile.id ===
              authUserId ||
            phoneProfile.auth_user_id ===
              authUserId
          )
        );

      if (
        phoneProfile &&
        !phoneBelongsToCurrentAuth
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "AUTH_ACCOUNT_EXISTS",
          conflictField:
            "phone",
          message:
            "К указанному номеру телефона уже привязан аккаунт AUTODEAR.",
        });
      }

      let savedProfile =
        null;

      if (existingProfile?.id) {
        const {
          data,
          error,
        } = await supabase
          .from("profiles")
          .update({
            auth_user_id:
              authUserId,

            name,

            phone,

            email,

            role:
              "user",

            city,

            updated_at:
              new Date().toISOString(),
          })
          .eq(
            "id",
            existingProfile.id
          )
          .select(profileFields)
          .single();

        if (error) {
          throw error;
        }

        savedProfile =
          data;
      } else {
        const {
          data,
          error,
        } = await supabase
          .from("profiles")
          .insert({
            id:
              authUserId,

            auth_user_id:
              authUserId,

            name,

            phone,

            email,

            role:
              "user",

            city,

            updated_at:
              new Date().toISOString(),
          })
          .select(profileFields)
          .single();

        if (error) {
          throw error;
        }

        savedProfile =
          data;
      }

      return res.status(200).json({
        ok: true,

        profile: {
          id:
            savedProfile?.id ||
            authUserId,

          authUserId:
            savedProfile
              ?.auth_user_id ||
            authUserId,

          name:
            savedProfile?.name ||
            name,

          phone:
            savedProfile?.phone ||
            phone,

          email:
            savedProfile?.email ||
            email,

          city:
            savedProfile?.city ||
            city,

          role:
            "user",

          avatarUrl:
            savedProfile
              ?.avatar_url ||
            null,
        },
      });
    } catch (error) {

      const errorText =
        [
          error?.message,
          error?.details,
          error?.hint,
        ]
          .filter(Boolean)
          .join(" ");

      const phoneConflict =
        error?.code ===
          "23505" &&
        /phone_normalized|profiles_phone_normalized_unique_idx/i.test(
          errorText
        );

      if (phoneConflict) {
        console.warn(
          "[AUTODEAR][ACCOUNT][PERSONAL_PHONE_CONFLICT_RACE]",
          {
            authUserId,
            phoneNormalized,
          }
        );

        return res.status(409).json({
          ok: false,
          error:
            "AUTH_ACCOUNT_EXISTS",
          conflictField:
            "phone",
          message:
            "К указанному номеру телефона уже привязан аккаунт AUTODEAR.",
        });
      }

      console.error(
        "[AUTODEAR][ACCOUNT][CREATE_PERSONAL_PROFILE_ERROR]",
        {
          authUserId,
          code:
            error?.code ||
            null,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "PERSONAL_PROFILE_CREATE_FAILED",
        message:
          "Не удалось создать личный профиль.",
      });
    }
  }
);


// AUTODEAR V394.38.3.5 isolated preview, disabled by default.
app.post("/api/autoreply/preview", require("./autoreply/autoreplyPreviewV39438").createPreviewHandler({
  resolveUser: resolveAuthenticatedUser,
  validate: async (req, args) => {
    if (!supabaseUrl || !supabaseAnonKey) throw Error("PREVIEW_AUTH_UNAVAILABLE");
    const token = String(req.headers.authorization || "").trim().slice(7).trim();
    const db = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
      global: {headers:{Authorization:"Bearer " + token}}
    });
    const r = await db.rpc("autodear_autoreply_preview_config_v39438", args).abortSignal(AbortSignal.timeout(10000));
    if (r.error) { if (r.error.code === "42501" || r.error.code === "P0001") return null; throw Error("PREVIEW_RPC_FAILED"); }
    return r.data;
  },
  reserve: async actor => {
    if (!supabaseServiceRole) throw Error("PREVIEW_QUOTA_UNAVAILABLE");
    const r = await supabaseServiceRole.rpc("autodear_autoreply_preview_reserve_v39438", {p_actor_id:actor}).abortSignal(AbortSignal.timeout(10000));
    if (r.error) throw Error("PREVIEW_QUOTA_FAILED");
    return r.data;
  }
}));

app.post("/api/account/link-existing", async (req, res) => {
  // AUTODEAR V377.8.5X.1: canonical business identity.
  const started = Date.now();
  res.once("finish", () => {
    console.log("[AUTODEAR][ACCOUNT_LINK_V37785X1]", {status: res.statusCode, ms: Date.now() - started});
  });
  const fail = (status, error) => res.status(status).json({ok: false, error});
  try {
    const authResult = await resolveAuthenticatedUser(req);
    const currentUser = authResult?.user;
    const currentAuthUserId = String(currentUser?.id || "").trim();
    if (!currentAuthUserId) return fail(401, authResult?.error || "AUTH_REQUIRED");
    if (!supabaseServiceRole || !supabaseUrl || !supabaseAnonKey) return fail(500, "AUTH_SERVICE_NOT_CONFIGURED");
    const db = supabaseServiceRole;
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!email || !password) return fail(400, "CREDENTIALS_REQUIRED");

    // Independent auth session per request; never sign out the user's other sessions.
    const verifier = createClient(supabaseUrl, supabaseAnonKey, {auth: {persistSession: false, autoRefreshToken: false, detectSessionInUrl: false}});
    const {data: signInData, error: signInError} = await verifier.auth.signInWithPassword({email, password});
    const linkedUser = signInData?.user;
    const linkedAuthUserId = String(linkedUser?.id || "").trim();
    if (signInData?.session) {
      try { await verifier.auth.signOut({scope: "local"}); } catch (_) { /* no secret logging */ }
    }
    if (signInError || !linkedAuthUserId) return fail(401, "INVALID_CREDENTIALS");
    if (linkedAuthUserId === currentAuthUserId) return fail(409, "SAME_ACCOUNT");

    const {data: linkedProfile, error: profileError} = await db.from("profiles")
      .select("id,auth_user_id,name,email,phone,role")
      .or(`auth_user_id.eq.${linkedAuthUserId},id.eq.${linkedAuthUserId}`)
      .limit(1).maybeSingle();
    if (profileError) return fail(500, "LINKED_PROFILE_LOOKUP_FAILED");
    if (linkedProfile?.auth_user_id && String(linkedProfile.auth_user_id) !== linkedAuthUserId) return fail(409, "LINKED_PROFILE_IDENTITY_CONFLICT");

    // A station is a listing/location, not a business account.
    const {data: accounts, error: businessError} = await db.from("business_accounts")
      .select("id,auth_user_id,business_name,legal_name,business_type,status")
      .eq("auth_user_id", linkedAuthUserId).limit(2);
    if (businessError || !Array.isArray(accounts)) return fail(500, "LINKED_BUSINESS_LOOKUP_FAILED");
    if (accounts.some(b => !b?.id || String(b.auth_user_id) !== linkedAuthUserId)) return fail(409, "LINKED_BUSINESS_IDENTITY_CONFLICT");
    // Existing unique index allows only one link per owner + linked auth user.
    if (accounts.length > 1) return fail(409, "LINKED_BUSINESS_AMBIGUOUS");
    const business = accounts[0] || null;
    const linkedRole = String(linkedProfile?.role || linkedUser?.user_metadata?.role || "").trim().toLowerCase();
    if (business && ["blocked", "disabled", "deleted"].includes(String(business.status || "").trim().toLowerCase())) return fail(403, "LINKED_BUSINESS_INACTIVE");
    if (!business && linkedRole === "business") return fail(409, "LINKED_BUSINESS_ACCOUNT_MISSING");
    if (!business && !linkedProfile) return fail(404, "AUTODEAR_ACCOUNT_NOT_FOUND");

    const stamp = new Date().toISOString();
    const row = {
      owner_auth_user_id: currentAuthUserId,
      linked_auth_user_id: linkedAuthUserId,
      business_id: business ? business.id : null,
      link_type: business ? "business" : "personal",
      owner_email: currentUser?.email || null,
      owner_phone: currentUser?.phone || null,
      linked_email: linkedUser?.email || linkedProfile?.email || null,
      linked_phone: linkedUser?.phone || linkedProfile?.phone || null,
      verified_at: stamp,
      updated_at: stamp,
    };
    const readPair = () => db.from("account_links").select("*")
      .eq("owner_auth_user_id", currentAuthUserId)
      .eq("linked_auth_user_id", linkedAuthUserId).maybeSingle();
    const matches = link => link && String(link.owner_auth_user_id) === currentAuthUserId &&
      String(link.linked_auth_user_id) === linkedAuthUserId && link.link_type === row.link_type &&
      (link.business_id == null ? null : String(link.business_id)) === (row.business_id == null ? null : String(row.business_id));
    let {data: link, error: readError} = await readPair();
    if (readError) return fail(500, "ACCOUNT_LINK_FAILED");
    if (!link) {
      const {data: inserted, error: insertError} = await db.from("account_links").insert(row).select("*").single();
      if (insertError) {
        if (String(insertError.code) !== "23505") return fail(500, "ACCOUNT_LINK_FAILED");
        // Retry only the read on a uniqueness race. Never overwrite another link.
        const retry = await readPair();
        if (retry.error) return fail(500, "ACCOUNT_LINK_FAILED");
        link = retry.data;
        if (!link) return fail(409, "ACCOUNT_LINK_IDENTITY_CONFLICT");
      } else link = inserted;
    }
    if (!matches(link)) return fail(409, "ACCOUNT_LINK_IDENTITY_CONFLICT");
    if (!link.verified_at) {
      // Fresh password proof allows verification of this exact existing row only.
      let q = db.from("account_links").update({verified_at: stamp, updated_at: stamp})
        .eq("id", link.id).eq("owner_auth_user_id", currentAuthUserId)
        .eq("linked_auth_user_id", linkedAuthUserId).eq("link_type", row.link_type).is("verified_at", null);
      q = row.business_id == null ? q.is("business_id", null) : q.eq("business_id", row.business_id);
      const verified = await q.select("*").maybeSingle();
      if (verified.error) return fail(500, "ACCOUNT_LINK_FAILED");
      if (verified.data) link = verified.data;
      else {
        const retry = await readPair();
        if (retry.error) return fail(500, "ACCOUNT_LINK_FAILED");
        link = retry.data;
      }
    }
    if (!matches(link) || !link.verified_at) return fail(409, "ACCOUNT_LINK_IDENTITY_CONFLICT");
    return res.json({
      ok: true, linkedAuthUserId,
      accountType: business ? "business" : "personal",
      businesses: business ? [{id: business.id, name: business.business_name || business.legal_name || "Бизнес AUTODEAR", businessType: business.business_type || null}] : [],
      links: [link],
    });
  } catch (_) {
    console.error("[AUTODEAR][ACCOUNT_LINK_V37785X1][UNEXPECTED]");
    return fail(500, "ACCOUNT_LINK_FAILED");
  }
});


// AUTODEAR_V311_6_BUSINESS_AVATAR
// Business account image is independent from profiles and stations.
app.patch("/api/account/business-avatar", async (req, res) => {
  // AUTODEAR V377.8.6E: use the caller's JWT and the existing Storage ownership RPC.
  const fail = (status, error) => res.status(status).json({ok: false, error});
  try {
    const authResult = await resolveAuthenticatedUser(req);
    const authId = String(authResult?.user?.id || "").trim();
    const header = String(req.headers?.authorization || "").trim();
    const token = /^Bearer\s+([^\s]+)$/i.exec(header)?.[1];
    if (!authId || !token) return fail(401, "AUTH_REQUIRED");
    if (!supabaseUrl || !supabaseAnonKey) return fail(503, "SUPABASE_UNAVAILABLE");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (typeof req.body?.businessId !== "string" || typeof req.body?.avatarUrl !== "string") {
      return fail(400, "INVALID_AVATAR_REQUEST");
    }
    const businessId = req.body.businessId.trim().toLowerCase();
    const avatarUrl = req.body.avatarUrl.trim();
    if (!uuid.test(businessId) || !uuid.test(authId) || avatarUrl.length > 2048) {
      return fail(400, "INVALID_AVATAR_REQUEST");
    }
    const base = new URL(supabaseUrl);
    if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
      return fail(503, "SUPABASE_UNAVAILABLE");
    }
    const prefix = base.origin + "/storage/v1/object/public/avatars/";
    if (!avatarUrl.startsWith(prefix)) return fail(400, "INVALID_AVATAR_REQUEST");
    const path = avatarUrl.slice(prefix.length);
    const folder = authId.toLowerCase() + "/business/" + businessId + "/";
    if (!path.startsWith(folder) || !/^avatar-[0-9]{10,}\.(jpg|png|webp)$/.test(path.slice(folder.length))) {
      return fail(400, "INVALID_AVATAR_REQUEST");
    }
    // Never use the privileged service client or mutate a shared auth session.
    const userDb = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {persistSession: false, autoRefreshToken: false, detectSessionInUrl: false},
      global: {headers: {Authorization: "Bearer " + token}},
    });
    const {data, error} = await userDb.rpc("set_business_account_avatar_v311", {
      p_business_id: businessId,
      p_storage_path: path,
    });
    if (error) {
      const message = String(error.message || "");
      if (message === "AUTH_REQUIRED" || error.code === "PGRST301" || error.code === "PGRST303") return fail(401, "AUTH_REQUIRED");
      if (message === "BUSINESS_ACCESS_DENIED" || error.code === "42501") return fail(403, "BUSINESS_ACCESS_DENIED");
      if (message === "BUSINESS_NOT_FOUND") return fail(404, "BUSINESS_NOT_FOUND");
      if (["INVALID_AVATAR_PATH", "INVALID_AVATAR_FILENAME", "AVATAR_UPLOAD_NOT_FOUND"].includes(message)) return fail(400, message);
      return fail(500, "BUSINESS_AVATAR_SAVE_FAILED");
    }
    // The RPC constructs its own canonical URL from the verified JWT issuer.
    // It can legitimately use a different project alias from the configured URL.
    if (typeof data !== "string" || !data.startsWith("https://") || !data.endsWith("/storage/v1/object/public/avatars/" + path)) {
      return fail(500, "BUSINESS_AVATAR_SAVE_FAILED");
    }
    return res.json({ok: true, businessId, avatarUrl: data});
  } catch (_) {
    console.error("[AUTODEAR][BUSINESS_AVATAR_V37786E][UNEXPECTED]");
    return fail(500, "BUSINESS_AVATAR_UNEXPECTED");
  }
});

app.get("/api/account/workspaces", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const authUserId =
    String(
      authUser?.id || ""
    ).trim();

  if (!authUserId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * ACCOUNT_CONTACT_AUTO_LINK_DISABLED_V1
     *
     * AUTODEAR больше не связывает Auth-аккаунты
     * автоматически только по совпадению email + phone.
     *
     * Новый источник истины:
     * - прямое authenticated ownership бизнеса;
     * - либо явное подтверждённое account link.
     *
     * Контактные данные сами по себе не дают право
     * подключить чужой business workspace.
     */


    /*
     * 1. Current profile.
     */
    const {
      data: currentProfile,
      error: currentProfileError,
    } = await supabaseReadWithRetry(
      () =>
        supabase
          .from("profiles")
          .select(
            [
              "id",
              "auth_user_id",
              "name",
              "email",
              "phone",
              "role",
              "city",
              "avatar_url",
            ].join(",")
          )
          .or(
            `auth_user_id.eq.${authUserId},id.eq.${authUserId}`
          )
          .limit(1)
          .maybeSingle(),
      "account_workspaces_current_profile"
    );

    if (currentProfileError) {
      console.error(
        "[AUTODEAR][ACCOUNT_WORKSPACES][PROFILE_ERROR]",
        {
          authUserId,
          code:
            currentProfileError.code ||
            null,
          message:
            currentProfileError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "ACCOUNT_PROFILE_LOOKUP_FAILED",
      });
    }


    /* AUTODEAR_V43_EXPLICIT_TWO_SLOTS
     * Only the authenticated account and ONE directly verified opposite-type
     * account are eligible. Never traverse other users' links.
     * This endpoint returns switcher metadata only; it does not grant access
     * to their data or money.
     */
    const { data: rawLinks, error: linksError } = await supabase
      .from("account_links")
      .select("*")
      .or([
        `owner_auth_user_id.eq.${authUserId}`,
        `linked_auth_user_id.eq.${authUserId}`,
      ].join(","))
      .eq("link_type", "business")
      .not("verified_at", "is", null);

    if (linksError) {
      console.error("[AUTODEAR][ACCOUNT_WORKSPACES][LINKS_ERROR]", {
        authUserId, code: linksError.code || null,
        message: linksError.message || null,
      });
      return res.status(500).json({
        ok: false, error: "ACCOUNT_LINKS_LOOKUP_FAILED",
      });
    }

    const directVerifiedLinks = (Array.isArray(rawLinks) ? rawLinks : [])
      .filter((link) => Boolean(link?.verified_at))
      .filter((link) =>
        String(link.owner_auth_user_id || "") === authUserId ||
        String(link.linked_auth_user_id || "") === authUserId
      );

    // Do not pick an arbitrary stranger when multiple links exist.
    // The current authenticated account always takes precedence.
    const counterparts = Array.from(new Set(directVerifiedLinks.map((link) =>
      String(link.owner_auth_user_id) === authUserId
        ? String(link.linked_auth_user_id || "")
        : String(link.owner_auth_user_id || "")
    ).filter((id) => id && id !== authUserId)));

    const authIdList = [authUserId, ...counterparts];
    const groupLinks = directVerifiedLinks;

    /*
     * 6. Profiles for personal / legacy linked auths.
     */
    let profiles = [];

    if (authIdList.length) {
      const {
        data,
        error,
      } = await supabase
        .from("profiles")
        .select(
          [
            "id",
            "auth_user_id",
            "name",
            "email",
            "phone",
            "role",
            "city",
            "avatar_url",
          ].join(",")
        )
        .in(
          "auth_user_id",
          authIdList
        );

      if (error) {
        console.error(
          "[AUTODEAR][ACCOUNT_WORKSPACES][PROFILES_ERROR]",
          {
            authUserId,
            code:
              error.code ||
              null,
            message:
              error.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ACCOUNT_PROFILES_LOOKUP_FAILED",
        });
      }

      profiles =
        Array.isArray(data)
          ? data
          : [];
    }


    /*
     * BUSINESS_ACCOUNT_WORKSPACE_SOURCE_V1
     *
     * Source of truth:
     *
     * business_accounts = business account
     * stations = business listings / locations
     *
     * A business account may exist with zero stations.
     */
    let businessAccounts = [];

    if (authIdList.length) {
      const {
        data,
        error,
      } = await supabase
        .from("business_accounts")
        .select(
          [
            "id",
            "auth_user_id",
            "business_type",
            "business_name",
            "legal_name",
            "inn",
            "ogrn",
            "phone",
            "email",
            "city",
            "avatar_url",
            "status",
            "created_at",
            "updated_at",
          ].join(",")
        )
        .in(
          "auth_user_id",
          authIdList
        )
        .order(
          "created_at",
          {
            ascending: true,
          }
        );

      if (error) {
        console.error(
          "[AUTODEAR][ACCOUNT_WORKSPACES][BUSINESS_ACCOUNTS_ERROR]",
          {
            authUserId,
            code:
              error.code ||
              null,
            message:
              error.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ACCOUNT_BUSINESS_ACCOUNTS_LOOKUP_FAILED",
        });
      }

      businessAccounts =
        Array.isArray(data)
          ? data
          : [];
    }


    /*
     * LEGACY_STATION_OWNER_MAP_V1
     *
     * stations.owner_id is text.
     *
     * Historically it can contain either:
     * - profiles.auth_user_id
     * - profiles.id
     *
     * Map both representations to the canonical
     * authenticated Supabase user id.
     */
    const stationOwnerToAuthId =
      new Map();

    authIdList.forEach(
      (value) => {
        const id =
          String(
            value || ""
          ).trim();

        if (id) {
          stationOwnerToAuthId.set(
            id,
            id
          );
        }
      }
    );

    profiles.forEach(
      (profile) => {
        const authId =
          String(
            profile?.auth_user_id ||
            profile?.id ||
            ""
          ).trim();

        const profileId =
          String(
            profile?.id ||
            ""
          ).trim();

        if (authId) {
          stationOwnerToAuthId.set(
            authId,
            authId
          );
        }

        if (
          profileId &&
          authId
        ) {
          stationOwnerToAuthId.set(
            profileId,
            authId
          );
        }
      }
    );


    const stationOwnerIds =
      Array.from(
        stationOwnerToAuthId.keys()
      );


    /*
     * Stations are loaded only to attach
     * station identity to a business account.
     *
     * They no longer create a business workspace.
     */
    let accountStations = [];

    if (stationOwnerIds.length) {
      const {
        data,
        error,
      } = await supabase
        .from("stations")
        .select(
          [
            "id",
            "owner_id",
            "is_active",
            "is_verified",
            "created_at",
          ].join(",")
        )
        .in(
          "owner_id",
          stationOwnerIds
        )
        .order(
          "created_at",
          {
            ascending: true,
          }
        );

      if (error) {
        console.error(
          "[AUTODEAR][ACCOUNT_WORKSPACES][STATIONS_ERROR]",
          {
            authUserId,
            code:
              error.code ||
              null,
            message:
              error.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ACCOUNT_BUSINESS_STATIONS_LOOKUP_FAILED",
        });
      }

      accountStations =
        Array.isArray(data)
          ? data
          : [];
    }


    const stationsByAuthUser =
      new Map();

    accountStations.forEach(
      (station) => {
        const rawOwnerId =
          String(
            station?.owner_id ||
            ""
          ).trim();

        const canonicalAuthId =
          stationOwnerToAuthId.get(
            rawOwnerId
          );

        if (!canonicalAuthId) {
          return;
        }

        const current =
          stationsByAuthUser.get(
            canonicalAuthId
          ) ||
          [];

        current.push(
          station
        );

        stationsByAuthUser.set(
          canonicalAuthId,
          current
        );
      }
    );


    const businessWorkspaces =
      businessAccounts.map(
        (businessAccount) => {
          const ownerAuthUserId =
            String(
              businessAccount
                ?.auth_user_id ||
              ""
            ).trim();

          const ownedStations =
            stationsByAuthUser.get(
              ownerAuthUserId
            ) ||
            [];

          const stationIds =
            ownedStations
              .map(
                (station) =>
                  String(
                    station?.id ||
                    ""
                  ).trim()
              )
              .filter(Boolean);

          const primaryStation =
            ownedStations[0] ||
            null;

          const normalizedStatus =
            String(
              businessAccount?.status ||
              "active"
            )
              .trim()
              .toLowerCase();

          const isActive =
            ![
              "blocked",
              "disabled",
              "deleted",
            ].includes(
              normalizedStatus
            );

          return {
            type:
              "business",

            /*
             * Business account identity.
             */
            id:
              businessAccount.id,

            businessAccountId:
              businessAccount.id,

            ownerId:
              ownerAuthUserId,

            name:
              businessAccount.business_name ||
              businessAccount.legal_name ||
              "Бизнес AUTODEAR",

            legalName:
              businessAccount.legal_name ||
              null,

            businessType:
              businessAccount.business_type ||
              null,

            inn:
              businessAccount.inn ||
              null,

            ogrn:
              businessAccount.ogrn ||
              null,

            phone:
              businessAccount.phone ||
              null,

            email:
              businessAccount.email ||
              null,

            city:
              businessAccount.city ||
              null,

            avatarUrl:
              businessAccount.avatar_url ||
              null,

            // AUTODEAR_V311_6_BUSINESS_AVATAR
            ownerAvatarUrl:
              businessAccount.avatar_url ||
              null,

            status:
              businessAccount.status ||
              null,

            isActive,

            isVerified:
              ownedStations.some(
                (station) =>
                  Boolean(
                    station?.is_verified
                  )
              ),

            /*
             * Station identity is separate.
             *
             * New business account may have:
             * primaryStationId = null
             * stationIds = []
             */
            primaryStationId:
              primaryStation?.id ||
              null,

            stationIds,
          };
        }
      );


    const personalProfiles =
      profiles
        .filter(
          (profile) =>
            String(
              profile?.role ||
              "user"
            )
              .trim()
              .toLowerCase() ===
            "user"
        )
        .map(
          (profile) => ({
            type:
              "personal",

            id:
              profile.auth_user_id ||
              profile.id,

            profileId:
              profile.id,

            authUserId:
              profile.auth_user_id ||
              profile.id,

            name:
              profile.name ||
              "Пользователь AUTODEAR",

            email:
              profile.email ||
              null,

            phone:
              profile.phone ||
              null,

            city:
              profile.city ||
              null,

            avatarUrl:
              profile.avatar_url ||
              null,
          })
        );


    /*
     * Current profile may have old id/auth_user_id shape,
     * so keep it visible even if the .in(auth_user_id)
     * lookup missed it.
     */
    if (
      currentProfile &&
      String(
        currentProfile.role ||
        "user"
      )
        .trim()
        .toLowerCase() ===
        "user"
    ) {
      const currentPersonalId =
        currentProfile.auth_user_id ||
        currentProfile.id;

      const exists =
        personalProfiles.some(
          (profile) =>
            String(
              profile.authUserId
            ) ===
            String(
              currentPersonalId
            )
        );

      if (!exists) {
        personalProfiles.unshift({
          type:
            "personal",

          id:
            currentPersonalId,

          profileId:
            currentProfile.id,

          authUserId:
            currentPersonalId,

          name:
            currentProfile.name ||
            "Пользователь AUTODEAR",

          email:
            currentProfile.email ||
            null,

          phone:
            currentProfile.phone ||
            null,

          city:
            currentProfile.city ||
            null,

          avatarUrl:
            currentProfile.avatar_url ||
            null,
        });
      }
    }


    // AUTODEAR_V43_EXPLICIT_TWO_SLOTS: max one personal and one business.
    // Current authenticated owner's slot wins. Foreign slots require an
    // actual directly verified link, not membership in a transitive group.
    const directlyLinkedPersonalIdsV43 = new Set(groupLinks
      .filter((link) => String(link.linked_auth_user_id || "") === authUserId)
      .map((link) => String(link.owner_auth_user_id || "")));
    const directlyLinkedBusinessIdsV43 = new Set(groupLinks
      .filter((link) => String(link.owner_auth_user_id || "") === authUserId)
      .map((link) => String(link.linked_auth_user_id || "")));

    const selectedPersonalV43 = personalProfiles.find((p) =>
      String(p.authUserId || "") === authUserId
    ) || personalProfiles.find((p) =>
      directlyLinkedPersonalIdsV43.has(String(p.authUserId || ""))
    );
    const selectedBusinessV43 = businessWorkspaces.find((b) =>
      String(b.ownerId || "") === authUserId
    ) || businessWorkspaces.find((b) =>
      directlyLinkedBusinessIdsV43.has(String(b.ownerId || "")) &&
      groupLinks.some((link) =>
        String(link.owner_auth_user_id || "") === authUserId &&
        String(link.linked_auth_user_id || "") === String(b.ownerId || "") &&
        String(link.business_id || "") === String(b.id || "")
      )
    );
    personalProfiles.splice(0, personalProfiles.length,
      ...(selectedPersonalV43 ? [selectedPersonalV43] : []));
    businessWorkspaces.splice(0, businessWorkspaces.length,
      ...(selectedBusinessV43 ? [selectedBusinessV43] : []));

    const workspaces = [
      ...personalProfiles,
      ...businessWorkspaces,
    ];


    console.log(
      "[AUTODEAR][ACCOUNT_WORKSPACES][OK]",
      {
        authUserId,
        personals:
          personalProfiles.length,
        businesses:
          businessWorkspaces.length,
        links:
          groupLinks.length,
      }
    );


    return res.json({
      ok: true,

      currentAuthUserId:
        authUserId,

      personalProfiles,

      businesses:
        businessWorkspaces,

      workspaces,

      links:
        groupLinks.map(
          (link) => ({
            id:
              link.id,

            ownerAuthUserId:
              link.owner_auth_user_id,

            linkedAuthUserId:
              link.linked_auth_user_id ||
              null,

            businessId:
              link.business_id ||
              null,

            linkType:
              link.link_type,

            verifiedAt:
              link.verified_at ||
              null,
          })
        ),
    });

  } catch (error) {
    console.error(
      "[AUTODEAR][ACCOUNT_WORKSPACES][UNEXPECTED]",
      {
        authUserId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "ACCOUNT_WORKSPACES_FAILED",
    });
  }
});


app.get("/api/auth/me", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const userId =
    String(
      authUser?.id || ""
    ).trim();

  if (!userId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: profile,
      error: profileError,
    } = await supabase
      .from("profiles")
      .select(
        [
          "id",
          "auth_user_id",
          "name",
          "email",
          "phone",
          "role",
          "city",
          "avatar_url",
        ].join(",")
      )
      .or(
        `auth_user_id.eq.${userId},id.eq.${userId}`
      )
      .limit(1)
      .maybeSingle();

    if (profileError) {
      console.error(
        "[AUTODEAR][WEB_AUTH][PROFILE_ERROR]",
        {
          userId,
          code:
            profileError.code ||
            null,
          message:
            profileError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "AUTH_PROFILE_LOOKUP_FAILED",
      });
    }

    /*
     * SECURITY:
     * Web permissions come only from profiles.role
     * loaded by the trusted server-side Supabase client.
     *
     * Never trust a role sent by the browser.
     */
    const allowedRoles =
      new Set([
        "user",
        "business",
        "admin",
        "director",
        "developer",
      ]);

    const rawRole =
      String(
        profile?.role || "user"
      )
        .trim()
        .toLowerCase();

    const role =
      allowedRoles.has(rawRole)
        ? rawRole
        : "user";

    const {
      data: stations,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        [
          "id",
          "owner_id",
          "name",
          "legal_name",
          "business_type",
          "city",
          "address",
          "phone",
          "email",
          "photo_url",
          "status",
          "is_active",
          "is_verified",
        ].join(",")
      )
      .eq("owner_id", userId)
      .order(
        "created_at",
        {
          ascending: true,
        }
      );

    if (stationsError) {
      console.error(
        "[AUTODEAR][WEB_AUTH][STATIONS_ERROR]",
        {
          userId,
          code:
            stationsError.code ||
            null,
          message:
            stationsError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "AUTH_BUSINESS_LOOKUP_FAILED",
      });
    }

    const ownedStations =
      Array.isArray(stations)
        ? stations
        : [];

    const hasBusiness =
      ownedStations.length > 0;

    /*
     * A real station owned by this authenticated
     * user grants access to the business workspace.
     *
     * Staff workspaces still require profiles.role.
     */
    const workspaces = [];

    if (
      hasBusiness ||
      role === "business"
    ) {
      workspaces.push("business");
    }

    if (role === "admin") {
      workspaces.push("admin");
    }

    if (role === "director") {
      workspaces.push("director");
    }

    if (role === "developer") {
      workspaces.push("developer");
    }

    console.log(
      "[AUTODEAR][WEB_AUTH][ME_OK]",
      {
        userId,
        role,
        hasBusiness,
        stations:
          ownedStations.length,
        workspaces,
      }
    );

    return res.json({
      ok: true,

      user: {
        id:
          userId,
        email:
          profile?.email ||
          authUser?.email ||
          null,
        name:
          profile?.name ||
          authUser?.user_metadata?.name ||
          null,
        phone:
          profile?.phone ||
          null,
        city:
          profile?.city ||
          null,
        avatarUrl:
          profile?.avatar_url ||
          null,
        role,
      },

      access: {
        role,
        hasBusiness,
        workspaces,
      },

      businesses:
        ownedStations.map(
          (station) => ({
            id:
              station.id,
            ownerId:
              station.owner_id,
            name:
              station.name ||
              station.legal_name ||
              "Бизнес AUTODEAR",
            legalName:
              station.legal_name ||
              null,
            businessType:
              station.business_type ||
              null,
            city:
              station.city ||
              null,
            address:
              station.address ||
              null,
            phone:
              station.phone ||
              null,
            email:
              station.email ||
              null,
            photoUrl:
              station.photo_url ||
              null,
            status:
              station.status ||
              null,
            isActive:
              station.is_active !== false,
            isVerified:
              station.is_verified === true,
          })
        ),
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][WEB_AUTH][ME_FATAL]",
      {
        userId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "AUTH_ME_FAILED",
    });
  }
});

app.get("/api/vehicle-reports/balance", async (req, res) => {
  try {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    const {
      data: balance,
      error,
    } = await supabase
      .from("vehicle_report_balances")
      .select(
        [
          "user_id",
          "basic_purchased",
          "basic_used",
          "basic_remaining",
          "extended_purchased",
          "extended_used",
          "extended_remaining",
          "maximum_purchased",
          "maximum_used",
          "maximum_remaining",
          "updated_at",
        ].join(",")
      )
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      console.error(
        "[AUTODEAR][VEHICLE_REPORT][BALANCE_ERROR]",
        {
          userId,
          code: error.code,
          message: error.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "VEHICLE_REPORT_BALANCE_ERROR",
      });
    }

    const result =
      balance || {
        user_id: userId,
        basic_purchased: 0,
        basic_used: 0,
        basic_remaining: 0,
        extended_purchased: 0,
        extended_used: 0,
        extended_remaining: 0,
        maximum_purchased: 0,
        maximum_used: 0,
        maximum_remaining: 0,
        updated_at: null,
      };

    console.log(
      "[AUTODEAR][VEHICLE_REPORT][BALANCE_OK]",
      {
        userId,
        basic:
          Number(
            result.basic_remaining || 0
          ),
        extended:
          Number(
            result.extended_remaining || 0
          ),
        maximum:
          Number(
            result.maximum_remaining || 0
          ),
      }
    );

    return res.json({
      ok: true,
      balance: {
        basic: {
          purchased:
            Number(
              result.basic_purchased || 0
            ),
          used:
            Number(
              result.basic_used || 0
            ),
          remaining:
            Number(
              result.basic_remaining || 0
            ),
        },
        extended: {
          purchased:
            Number(
              result.extended_purchased || 0
            ),
          used:
            Number(
              result.extended_used || 0
            ),
          remaining:
            Number(
              result.extended_remaining || 0
            ),
        },
        maximum: {
          purchased:
            Number(
              result.maximum_purchased || 0
            ),
          used:
            Number(
              result.maximum_used || 0
            ),
          remaining:
            Number(
              result.maximum_remaining || 0
            ),
        },
      },
      updatedAt:
        result.updated_at || null,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][VEHICLE_REPORT][BALANCE_UNKNOWN_ERROR]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        "VEHICLE_REPORT_BALANCE_UNKNOWN_ERROR",
    });
  }
});

app.get("/api/vehicle-reports/products", async (req, res) => {
  try {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    const {
      data,
      error,
    } = await supabase
      .from("vehicle_report_products")
      .select(
        "id,report_type,quantity,unit_price_kopecks,total_price_kopecks,sort_order"
      )
      .eq("is_active", true)
      .order("report_type", {
        ascending: true,
      })
      .order("sort_order", {
        ascending: true,
      })
      .order("quantity", {
        ascending: true,
      });

    if (error) {
      console.error(
        "[AUTODEAR][VEHICLE_REPORT][PRODUCTS_ERROR]",
        {
          userId,
          code: error.code,
          message: error.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "VEHICLE_REPORT_PRODUCTS_ERROR",
      });
    }

    const products =
      Array.isArray(data)
        ? data.map((item) => ({
            id: item.id,
            reportType:
              item.report_type,
            quantity:
              Number(
                item.quantity || 0
              ),
            unitPriceKopecks:
              Number(
                item.unit_price_kopecks || 0
              ),
            totalPriceKopecks:
              Number(
                item.total_price_kopecks || 0
              ),
          }))
        : [];

    console.log(
      "[AUTODEAR][VEHICLE_REPORT][PRODUCTS_OK]",
      {
        userId,
        count:
          products.length,
      }
    );

    return res.json({
      ok: true,
      products,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][VEHICLE_REPORT][PRODUCTS_UNKNOWN_ERROR]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        "VEHICLE_REPORT_PRODUCTS_UNKNOWN_ERROR",
    });
  }
});

/*
 * Получение сохранённого отчёта проверки автомобиля.
 *
 * Отчёт доступен только владельцу:
 * авторизованный user_id обязан совпадать с
 * vehicle_check_reports.user_id.
 */
app.get("/api/vehicle-reports/:reportId", async (req, res) => {
  try {
    const authResult =
      await resolveAuthenticatedUser(req);

    const userId =
      String(
        authResult?.user?.id || ""
      ).trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    const reportId =
      String(
        req.params?.reportId || ""
      ).trim();

    if (!reportId) {
      return res.status(400).json({
        ok: false,
        error:
          "VEHICLE_REPORT_ID_REQUIRED",
      });
    }

    const {
      data: report,
      error,
    } = await supabase
      .from("vehicle_check_reports")
      .select("*")
      .eq("id", reportId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      console.error(
        "[AUTODEAR][VEHICLE_REPORT][GET_ERROR]",
        {
          userId,
          reportId,
          code:
            error.code || null,
          message:
            error.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "VEHICLE_REPORT_GET_ERROR",
      });
    }

    if (!report) {
      /*
       * Намеренно не различаем:
       * - отчёта нет;
       * - отчёт принадлежит другому пользователю.
       *
       * Так мы не раскрываем существование
       * чужих reportId.
       */
      return res.status(404).json({
        ok: false,
        error:
          "VEHICLE_REPORT_NOT_FOUND",
      });
    }

    console.log(
      "[AUTODEAR][VEHICLE_REPORT][GET_OK]",
      {
        userId,
        reportId,
        reportType:
          report.report_type,
      }
    );

    return res.json({
      ok: true,

      reportId:
        report.id,

      reportType:
        report.report_type,

      reportVersion:
        report.report_version,

      vin:
        report.vin,

      plate:
        report.plate,

      provider:
        report.provider,

      status:
        report.status,

      created_at:
        report.created_at,

      completed_at:
        report.completed_at,

      result:
        report.normalized_json || {},

      raw:
        report.raw_json || {},

      ai: {
        riskLevel:
          report.risk_level || null,

        title:
          report.risk_title || null,

        summary:
          report.ai_summary || null,
      },
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][VEHICLE_REPORT][GET_UNKNOWN_ERROR]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        "VEHICLE_REPORT_GET_UNKNOWN_ERROR",
    });
  }
});


/*
 * ============================================================
 * AUTODEAR — APP UPDATE POLICY API
 * ============================================================
 *
 * Public GET:
 *   GET /api/app-update-policy
 *
 * Protected director PATCH:
 *   PATCH /api/director/app-update-policy
 *
 * Источник истины:
 *   public.app_update_policy
 *
 * Клиент НЕ получает service_role и не пишет
 * напрямую в app_update_policy.
 * ============================================================
 */

function normalizeAutodearUpdatePolicyUrl(value) {
  const url =
    String(value || "")
      .trim();

  if (!url) {
    return "";
  }

  if (!/^https:\/\//i.test(url)) {
    return "";
  }

  return url;
}

function normalizeAutodearUpdatePolicyString(
  value,
  maxLength
) {
  const result =
    String(value ?? "")
      .trim();

  return result.slice(
    0,
    maxLength
  );
}

function mapAutodearUpdatePolicy(row) {
  const source =
    row || {};

  return {
    id:
      "production",

    android: {
      forceUpdateEnabled:
        Boolean(
          source.android_force_update_enabled
        ),

      minVersionCode:
        Number.isFinite(
          Number(
            source.android_min_version_code
          )
        )
          ? Number(
              source.android_min_version_code
            )
          : 0,

      minVersion:
        String(
          source.android_min_version ||
            ""
        ),

      storeUrl:
        String(
          source.android_store_url ||
            ""
        ),
    },

    ios: {
      forceUpdateEnabled:
        Boolean(
          source.ios_force_update_enabled
        ),

      minBuild:
        String(
          source.ios_min_build ||
            ""
        ),

      minVersion:
        String(
          source.ios_min_version ||
            ""
        ),

      storeUrl:
        String(
          source.ios_store_url ||
            ""
        ),
    },

    title:
      String(
        source.title ||
          "Доступно обновление"
      ),

    message:
      String(
        source.message ||
          "Для продолжения работы необходимо обновить приложение."
      ),

    updatedAt:
      source.updated_at ||
      null,

    updatedBy:
      source.updated_by ||
      null,
  };
}


/*
 * Public policy read.
 *
 * This route intentionally does not require
 * an authenticated user: it is used by the
 * application before normal navigation.
 */
app.get(
  "/api/app-update-policy",
  async (req, res) => {
    try {
      res.set(
        "Cache-Control",
        "no-store, no-cache, must-revalidate"
      );

      if (!supabaseServiceRole) {
        return res
          .status(500)
          .json({
            ok: false,
            error:
              "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
          });
      }

      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "app_update_policy"
          )
          .select(
            [
              "id",
              "android_force_update_enabled",
              "android_min_version_code",
              "android_min_version",
              "android_store_url",
              "ios_force_update_enabled",
              "ios_min_build",
              "ios_min_version",
              "ios_store_url",
              "title",
              "message",
              "updated_at",
              "updated_by",
            ].join(",")
          )
          .eq(
            "id",
            "production"
          )
          .maybeSingle();

      if (error) {
        console.error(
          "[AUTODEAR][APP_UPDATE_POLICY][GET_ERROR]",
          error
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_GET_FAILED",
          });
      }

      if (!data) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_NOT_FOUND",
          });
      }

      return res.json({
        ok: true,
        policy:
          mapAutodearUpdatePolicy(
            data
          ),
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][APP_UPDATE_POLICY][GET_FATAL]",
        error
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "APP_UPDATE_POLICY_GET_FATAL",
        });
    }
  }
);


/*
 * Director-only policy read.
 *
 * GET is protected intentionally: the public application
 * check and the director management screen are separate
 * access paths.
 */
app.get(
  "/api/director/app-update-policy",
  async (req, res) => {
    try {
      if (!supabaseServiceRole) {
        return res
          .status(500)
          .json({
            ok: false,
            error:
              "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
          });
      }

      const access =
        await resolveStaffAccess(
          req,
          "director"
        );

      if (!access.ok) {
        return res
          .status(
            access.status || 403
          )
          .json({
            ok: false,
            error:
              access.error ||
              "STAFF_ACCESS_DENIED",
          });
      }

      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "app_update_policy"
          )
          .select(
            [
              "id",
              "android_force_update_enabled",
              "android_min_version_code",
              "android_min_version",
              "android_store_url",
              "ios_force_update_enabled",
              "ios_min_build",
              "ios_min_version",
              "ios_store_url",
              "title",
              "message",
              "updated_at",
              "updated_by",
            ].join(",")
          )
          .eq(
            "id",
            "production"
          )
          .maybeSingle();

      if (error) {
        console.error(
          "[AUTODEAR][APP_UPDATE_POLICY][DIRECTOR_GET_ERROR]",
          error
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_DIRECTOR_GET_FAILED",
          });
      }

      if (!data) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_NOT_FOUND",
          });
      }

      return res.json({
        ok: true,
        policy:
          mapAutodearUpdatePolicy(
            data
          ),
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][APP_UPDATE_POLICY][DIRECTOR_GET_FATAL]",
        error
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "APP_UPDATE_POLICY_DIRECTOR_GET_FATAL",
        });
    }
  }
);


/*
 * Director-only policy update.
 */
app.patch(
  "/api/director/app-update-policy",
  async (req, res) => {
    try {
      if (!supabaseServiceRole) {
        return res
          .status(500)
          .json({
            ok: false,
            error:
              "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
          });
      }

      const access =
        await resolveStaffAccess(
          req,
          "director"
        );

      if (!access.ok) {
        return res
          .status(
            access.status || 403
          )
          .json({
            ok: false,
            error:
              access.error ||
              "STAFF_ACCESS_DENIED",
          });
      }

      const body =
        req.body &&
        typeof req.body ===
          "object" &&
        !Array.isArray(
          req.body
        )
          ? req.body
          : {};

      const {
        data: current,
        error: currentError,
      } =
        await supabaseServiceRole
          .from(
            "app_update_policy"
          )
          .select("*")
          .eq(
            "id",
            "production"
          )
          .maybeSingle();

      if (currentError) {
        console.error(
          "[AUTODEAR][APP_UPDATE_POLICY][CURRENT_ERROR]",
          currentError
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_CURRENT_READ_FAILED",
          });
      }

      if (!current) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_NOT_FOUND",
          });
      }

      const update = {};

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "androidForceUpdateEnabled"
        )
      ) {
        if (
          typeof body.androidForceUpdateEnabled !==
          "boolean"
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "ANDROID_FORCE_UPDATE_ENABLED_INVALID",
            });
        }

        update.android_force_update_enabled =
          body.androidForceUpdateEnabled;
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "androidMinVersionCode"
        )
      ) {
        const value =
          Number(
            body.androidMinVersionCode
          );

        if (
          !Number.isInteger(value) ||
          value < 0
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "ANDROID_MIN_VERSION_CODE_INVALID",
            });
        }

        update.android_min_version_code =
          value;
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "androidMinVersion"
        )
      ) {
        update.android_min_version =
          normalizeAutodearUpdatePolicyString(
            body.androidMinVersion,
            32
          );
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "androidStoreUrl"
        )
      ) {
        const raw =
          String(
            body.androidStoreUrl ||
              ""
          ).trim();

        if (
          raw &&
          !/^https:\/\//i.test(raw)
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "ANDROID_STORE_URL_INVALID",
            });
        }

        update.android_store_url =
          normalizeAutodearUpdatePolicyUrl(
            raw
          );
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "iosForceUpdateEnabled"
        )
      ) {
        if (
          typeof body.iosForceUpdateEnabled !==
          "boolean"
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "IOS_FORCE_UPDATE_ENABLED_INVALID",
            });
        }

        update.ios_force_update_enabled =
          body.iosForceUpdateEnabled;
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "iosMinBuild"
        )
      ) {
        update.ios_min_build =
          normalizeAutodearUpdatePolicyString(
            body.iosMinBuild,
            32
          );
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "iosMinVersion"
        )
      ) {
        update.ios_min_version =
          normalizeAutodearUpdatePolicyString(
            body.iosMinVersion,
            32
          );
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "iosStoreUrl"
        )
      ) {
        const raw =
          String(
            body.iosStoreUrl ||
              ""
          ).trim();

        if (
          raw &&
          !/^https:\/\//i.test(raw)
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "IOS_STORE_URL_INVALID",
            });
        }

        update.ios_store_url =
          normalizeAutodearUpdatePolicyUrl(
            raw
          );
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "title"
        )
      ) {
        update.title =
          normalizeAutodearUpdatePolicyString(
            body.title,
            200
          );

        if (!update.title) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "APP_UPDATE_TITLE_REQUIRED",
            });
        }
      }

      if (
        Object.prototype.hasOwnProperty.call(
          body,
          "message"
        )
      ) {
        update.message =
          normalizeAutodearUpdatePolicyString(
            body.message,
            2000
          );

        if (!update.message) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "APP_UPDATE_MESSAGE_REQUIRED",
            });
        }
      }

      if (
        Object.keys(update).length ===
        0
      ) {
        return res
          .status(400)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_NO_CHANGES",
          });
      }

      const merged = {
        ...current,
        ...update,
      };

      if (
        merged.android_force_update_enabled
      ) {
        if (
          Number(
            merged.android_min_version_code
          ) <= 0
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "ANDROID_FORCE_UPDATE_MIN_VERSION_REQUIRED",
            });
        }

        if (
          !String(
            merged.android_store_url ||
              ""
          ).trim()
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "ANDROID_FORCE_UPDATE_STORE_URL_REQUIRED",
            });
        }
      }

      if (
        merged.ios_force_update_enabled
      ) {
        if (
          !String(
            merged.ios_min_build ||
              ""
          ).trim() &&
          !String(
            merged.ios_min_version ||
              ""
          ).trim()
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "IOS_FORCE_UPDATE_VERSION_REQUIRED",
            });
        }

        if (
          !String(
            merged.ios_store_url ||
              ""
          ).trim()
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "IOS_FORCE_UPDATE_STORE_URL_REQUIRED",
            });
        }
      }

      update.updated_at =
        new Date().toISOString();

      update.updated_by =
        access.actor?.authUserId ||
        null;

      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "app_update_policy"
          )
          .update(update)
          .eq(
            "id",
            "production"
          )
          .select("*")
          .single();

      if (error) {
        console.error(
          "[AUTODEAR][APP_UPDATE_POLICY][UPDATE_ERROR]",
          error
        );

        return res
          .status(500)
          .json({
            ok: false,
            error:
              "APP_UPDATE_POLICY_UPDATE_FAILED",
          });
      }

      return res.json({
        ok: true,
        policy:
          mapAutodearUpdatePolicy(
            data
          ),
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][APP_UPDATE_POLICY][PATCH_FATAL]",
        error
      );

      return res
        .status(
          Number(
            error?.statusCode ||
              500
          )
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "APP_UPDATE_POLICY_PATCH_FATAL",
        });
    }
  }
);



app.get("/download", (req, res) => {
  const googlePlayUrl = String(process.env.AUTODEAR_GOOGLE_PLAY_URL || "").trim();
  const ruStoreUrl = String(process.env.AUTODEAR_RUSTORE_URL || "").trim();
  const appStoreUrl = String(process.env.AUTODEAR_APP_STORE_URL || "").trim();

  const storeButton = (url, title, subtitle) => {
    if (!url) {
      return `
        <div class="store disabled">
          <strong>${title}</strong>
          <span>${subtitle} — скоро</span>
        </div>
      `;
    }

    return `
      <a class="store" href="${url}" rel="noopener noreferrer">
        <strong>${title}</strong>
        <span>${subtitle}</span>
      </a>
    `;
  };

  res
    .status(200)
    .type("html")
    .send(`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta
    name="viewport"
    content="width=device-width,initial-scale=1,maximum-scale=1"
  />
  <title>AUTODEAR — скачать приложение</title>

  <style>
    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background:
        radial-gradient(circle at top, #263244 0%, #111827 48%, #090d14 100%);
      color: #ffffff;
      font-family:
        -apple-system,
        BlinkMacSystemFont,
        "Segoe UI",
        Arial,
        sans-serif;
    }

    .card {
      width: 100%;
      max-width: 520px;
      padding: 34px 28px;
      border: 1px solid rgba(255,255,255,.13);
      border-radius: 30px;
      background: rgba(17,24,39,.88);
      box-shadow: 0 24px 80px rgba(0,0,0,.38);
      text-align: center;
    }

    .logo {
      display: inline-flex;
      align-items: center;
      font-size: 36px;
      font-weight: 900;
      letter-spacing: 1px;
    }

    .auto {
      color: #FFD21F;
    }

    .dear {
      color: #FFFFFF;
    }

    h1 {
      margin: 24px 0 8px;
      font-size: 28px;
      line-height: 1.2;
    }

    .lead {
      margin: 0 auto;
      max-width: 410px;
      color: #AEB7C5;
      font-size: 16px;
      line-height: 1.55;
    }

    .stores {
      display: grid;
      gap: 12px;
      margin-top: 28px;
    }

    .store {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 15px 18px;
      border-radius: 17px;
      background: #FFD21F;
      color: #111827;
      text-decoration: none;
    }

    .store strong {
      font-size: 16px;
    }

    .store span {
      font-size: 13px;
      opacity: .75;
    }

    .store.disabled {
      background: #232D3D;
      color: #98A2B3;
    }

    .footer {
      margin-top: 26px;
      color: #667085;
      font-size: 12px;
    }
  </style>
</head>

<body>
  <main class="card">
    <div class="logo">
      <span class="auto">AUTO</span><span class="dear">DEAR</span>
    </div>

    <h1>Всё для автомобиля — в одном приложении</h1>

    <p class="lead">
      Проверка автомобиля, сервисы рядом, объявления, гараж,
      история обслуживания, чаты и AI-помощник.
    </p>

    <div class="stores">
      ${storeButton(
        googlePlayUrl,
        "Google Play",
        "Версия для Android"
      )}

      ${storeButton(
        ruStoreUrl,
        "RuStore",
        "Версия для Android"
      )}

      ${storeButton(
        appStoreUrl,
        "App Store",
        "Версия для iPhone"
      )}
    </div>

    <div class="footer">
      AUTODEAR © ${new Date().getFullYear()}
    </div>
  </main>
</body>
</html>`);
});

app.get("/version", (req, res) => {
  res.json({
    ok: true,
    version: "developer-diagnose-api",
    expectedLatestCommit: "developer-diagnose-api",
  });
});





function normalizeVin(value = "") {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-HJ-NPR-Z0-9]/g, "")
    .slice(0, 17);
}

function mapVpicFuel(value = "") {
  const text = String(value || "").toLowerCase();

  if (text.includes("electric")) return "electric";
  if (text.includes("hybrid")) return "hybrid";
  if (text.includes("diesel")) return "diesel";

  return "petrol";
}

function mapVpicTransmission(value = "") {
  const text = String(value || "").toLowerCase();

  if (
    text.includes("manual") ||
    text.includes("mechanical")
  ) {
    return "manual";
  }

  if (
    text.includes("cvt") ||
    text.includes("automatic")
  ) {
    return "automatic";
  }

  if (
    text.includes("dual-clutch") ||
    text.includes("dual clutch") ||
    text.includes("dct") ||
    text.includes("automated manual")
  ) {
    return "robot";
  }

  return "";
}

function cleanJsonText(value = "") {
  return String(value || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}


function normalizeVehiclePlate(value = "") {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[^АВЕКМНОРСТУХA-Z0-9]/g, "");
}

function normalizeGeocodeText(value = "") {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

app.post("/api/address-suggest", async (req, res) => {
  try {
    const apiKey = String(process.env.DADATA_API_KEY || "").trim();

    if (!apiKey) {
      return res.status(503).json({
        ok: false,
        error: "DADATA_API_KEY_NOT_CONFIGURED",
      });
    }

    const city = normalizeGeocodeText(req.body?.city);
    const query = normalizeGeocodeText(req.body?.query);
    const selected = req.body?.selected === true;

    if (!query) {
      return res.status(400).json({
        ok: false,
        error: "QUERY_REQUIRED",
      });
    }

    const payload = {
      query,
      count: selected ? 1 : 10,
      language: "ru",
    };

    if (!selected && city) {
      payload.locations = [{ city }];
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    let response;

    try {
      response = await fetch(
        "https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/address",
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Token ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }
      );
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      const providerText = await response.text().catch(() => "");

      console.warn("[AUTODEAR][DADATA][HTTP_ERROR]", {
        status: response.status,
        body: providerText.slice(0, 300),
      });

      return res.status(502).json({
        ok: false,
        error: `DADATA_PROVIDER_HTTP_${response.status}`,
      });
    }

    const data = await response.json();
    const suggestions = Array.isArray(data?.suggestions)
      ? data.suggestions
      : [];

    const items = suggestions.map((item) => {
      const details = item?.data || {};

      const latitude =
        details.geo_lat == null ? null : Number(details.geo_lat);
      const longitude =
        details.geo_lon == null ? null : Number(details.geo_lon);

      return {
        value: String(item?.value || ""),
        unrestrictedValue: String(
          item?.unrestricted_value || item?.value || ""
        ),
        city: String(
          details.city ||
            details.settlement ||
            city ||
            ""
        ),
        street: String(details.street_with_type || ""),
        house: String(details.house || ""),
        postalCode: String(details.postal_code || ""),
        fiasId: String(details.fias_id || ""),
        fiasLevel:
          details.fias_level == null
            ? null
            : Number(details.fias_level),
        latitude: Number.isFinite(latitude) ? latitude : null,
        longitude: Number.isFinite(longitude) ? longitude : null,
        qcGeo:
          details.qc_geo == null
            ? null
            : Number(details.qc_geo),
      };
    });

    return res.json({
      ok: true,
      city,
      query,
      selected,
      items,
    });
  } catch (error) {
    const aborted = error?.name === "AbortError";

    console.error("[AUTODEAR][DADATA][ADDRESS_SUGGEST_ERROR]", {
      message: error?.message || String(error),
      aborted,
    });

    return res.status(aborted ? 504 : 500).json({
      ok: false,
      error: aborted
        ? "DADATA_TIMEOUT"
        : "ADDRESS_SUGGEST_FAILED",
    });
  }
});

app.post("/api/geocode", async (req, res) => {
  try {
    const city = normalizeGeocodeText(req.body?.city);
    const address = normalizeGeocodeText(req.body?.address);

    if (!address) {
      return res.status(400).json({
        ok: false,
        error: "ADDRESS_REQUIRED",
      });
    }

    const query = [city, address]
      .filter(Boolean)
      .join(", ");

    const cacheKey = query.toLowerCase();

    if (geocodeCache.has(cacheKey)) {
      return res.json({
        ...geocodeCache.get(cacheKey),
        cached: true,
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    let response;

    try {
      const url =
        "https://nominatim.openstreetmap.org/search" +
        `?format=jsonv2&limit=1&addressdetails=1&q=${encodeURIComponent(query)}`;

      response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Accept-Language": "ru",
          "User-Agent":
            process.env.NOMINATIM_USER_AGENT ||
            "AUTODEAR/1.0",
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      return res.status(502).json({
        ok: false,
        error: `GEOCODE_PROVIDER_HTTP_${response.status}`,
      });
    }

    const data = await response.json();
    const item = Array.isArray(data) ? data[0] : null;

    if (!item) {
      return res.status(404).json({
        ok: false,
        error: "ADDRESS_NOT_FOUND",
        query,
      });
    }

    const latitude = Number(item.lat);
    const longitude = Number(item.lon);

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude)
    ) {
      return res.status(502).json({
        ok: false,
        error: "INVALID_GEOCODE_COORDINATES",
      });
    }

    const result = {
      ok: true,
      latitude,
      longitude,
      displayName: String(item.display_name || query),
      query,
      cached: false,
    };

    geocodeCache.set(cacheKey, result);

    return res.json(result);
  } catch (error) {
    const message = String(error?.message || error || "");

    console.log("[AUTODEAR][GEOCODE_ERROR]", message);

    return res.status(
      message.toLowerCase().includes("abort")
        ? 504
        : 500
    ).json({
      ok: false,
      error: message.toLowerCase().includes("abort")
        ? "GEOCODE_TIMEOUT"
        : "GEOCODE_FAILED",
    });
  }
});

app.post("/api/route-distance", async (req, res) => {
  try {
    const fromLat = Number(req.body?.fromLat);
    const fromLng = Number(req.body?.fromLng);
    const toLat = Number(req.body?.toLat);
    const toLng = Number(req.body?.toLng);

    const coordinatesValid =
      Number.isFinite(fromLat) &&
      Number.isFinite(fromLng) &&
      Number.isFinite(toLat) &&
      Number.isFinite(toLng) &&
      fromLat >= -90 &&
      fromLat <= 90 &&
      toLat >= -90 &&
      toLat <= 90 &&
      fromLng >= -180 &&
      fromLng <= 180 &&
      toLng >= -180 &&
      toLng <= 180;

    if (!coordinatesValid) {
      return res.status(400).json({
        ok: false,
        error: "ROUTE_COORDINATES_INVALID",
      });
    }

    /*
     * Округляем только ключ кэша.
     * В сам routing provider передаём исходные координаты.
     */
    const cacheKey = [
      fromLat.toFixed(5),
      fromLng.toFixed(5),
      toLat.toFixed(5),
      toLng.toFixed(5),
    ].join(":");

    if (routeDistanceCache.has(cacheKey)) {
      return res.json({
        ...routeDistanceCache.get(cacheKey),
        cached: true,
      });
    }

    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      8000
    );

    let response;

    try {
      /*
       * OSRM принимает координаты в порядке:
       * longitude,latitude
       */
      const coordinates =
        `${fromLng},${fromLat};${toLng},${toLat}`;

      const url =
        "https://router.project-osrm.org/route/v1/driving/" +
        coordinates +
        "?overview=false&alternatives=false&steps=false";

      response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "AUTODEAR/1.0",
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      console.warn(
        "[AUTODEAR][ROUTE_DISTANCE][PROVIDER_HTTP_ERROR]",
        {
          status: response.status,
        }
      );

      return res.status(502).json({
        ok: false,
        error:
          `ROUTE_PROVIDER_HTTP_${response.status}`,
      });
    }

    const data =
      await response.json().catch(() => null);

    const route =
      Array.isArray(data?.routes)
        ? data.routes[0] || null
        : null;

    const distanceMeters =
      Number(route?.distance);

    const durationSeconds =
      Number(route?.duration);

    if (
      !route ||
      !Number.isFinite(distanceMeters) ||
      distanceMeters < 0 ||
      !Number.isFinite(durationSeconds) ||
      durationSeconds < 0
    ) {
      return res.status(502).json({
        ok: false,
        error: "ROUTE_PROVIDER_RESULT_INVALID",
      });
    }

    const result = {
      ok: true,
      distanceKm:
        Math.round((distanceMeters / 1000) * 10) /
        10,
      durationMinutes:
        Math.max(
          1,
          Math.round(durationSeconds / 60)
        ),
      provider: "osrm",
      cached: false,
    };

    /*
     * Ограничиваем RAM cache, чтобы процесс Render
     * не накапливал ключи бесконечно.
     */
    if (routeDistanceCache.size >= 2000) {
      routeDistanceCache.clear();
    }

    routeDistanceCache.set(
      cacheKey,
      result
    );

    return res.json(result);
  } catch (error) {
    const message =
      String(
        error?.message ||
        error ||
        ""
      );

    const aborted =
      error?.name === "AbortError" ||
      message
        .toLowerCase()
        .includes("abort");

    console.warn(
      "[AUTODEAR][ROUTE_DISTANCE][ERROR]",
      {
        aborted,
        message,
      }
    );

    return res
      .status(aborted ? 504 : 502)
      .json({
        ok: false,
        error: aborted
          ? "ROUTE_PROVIDER_TIMEOUT"
          : "ROUTE_PROVIDER_FAILED",
      });
  }
});

/*
 * Временный диагностический endpoint.
 *
 * Принимает ТОЧНО такое же тело, как настоящее
 * распознавание СТС, но не обращается к OpenAI.
 *
 * Нужен, чтобы отделить:
 * iPhone -> AUTODEAR API upload
 * от
 * AUTODEAR API -> OpenAI Vision.
 */
/*
 * Выдаёт одноразовый signed upload token для временного СТС.
 *
 * Файл остаётся в приватном bucket ai-temp.
 * Телефону не требуется Supabase Auth-сессия для самого upload.
 */
app.post("/api/vehicle/sts-upload-url", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    const userId = String(
      req.body?.userId || ""
    ).trim();

    if (
      !userId ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(userId)
    ) {
      return res.status(400).json({
        ok: false,
        error: "INVALID_USER_ID",
      });
    }

    const storageBucket = "ai-temp";

    const storagePath =
      `${userId}/sts/sts-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}.jpg`;

    const {
      data,
      error,
    } = await supabase.storage
      .from(storageBucket)
      .createSignedUploadUrl(
        storagePath
      );

    if (
      error ||
      !data?.token
    ) {
      console.error(
        "[AUTODEAR][STS_SIGNED_UPLOAD][CREATE_ERROR]",
        error?.message ||
          "SIGNED_UPLOAD_TOKEN_MISSING"
      );

      return res.status(502).json({
        ok: false,
        error:
          "STS_SIGNED_UPLOAD_CREATE_FAILED",
        details:
          error?.message ||
          "SIGNED_UPLOAD_TOKEN_MISSING",
      });
    }

    console.log(
      "[AUTODEAR][STS_SIGNED_UPLOAD][CREATED]",
      {
        userId,
        storageBucket,
        storagePath,
      }
    );

    return res.json({
      ok: true,
      storageBucket,
      storagePath,
      token: data.token,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][STS_SIGNED_UPLOAD][ERROR]",
      error?.message || error
    );

    return res.status(500).json({
      ok: false,
      error:
        "STS_SIGNED_UPLOAD_CREATE_FAILED",
    });
  }
});

app.post("/api/vehicle/read-sts-upload-probe", (req, res) => {
  const startedAt = Date.now();

  const imageBase64 = String(
    req.body?.imageBase64 ||
    req.body?.base64 ||
    ""
  ).trim();

  const mimeType = String(
    req.body?.mimeType ||
    ""
  ).trim();

  console.log(
    "[AUTODEAR][STS_UPLOAD_PROBE][OK]",
    {
      base64Chars: imageBase64.length,
      approxBytes: Math.round(
        imageBase64.length * 0.75
      ),
      mimeType,
      ms: Date.now() - startedAt,
    }
  );

  return res.json({
    ok: true,
    received: true,
    base64Chars: imageBase64.length,
    approxBytes: Math.round(
      imageBase64.length * 0.75
    ),
    mimeType,
  });
});

const parseStsMultipartIfNeeded = (
  req,
  res,
  next
) => {
  const contentType = String(
    req.headers["content-type"] || ""
  ).toLowerCase();

  if (
    !contentType.startsWith(
      "multipart/form-data"
    )
  ) {
    return next();
  }

  return stsMultipartUpload.single(
    "image"
  )(req, res, next);
};

app.post(
  "/api/vehicle/read-sts",
  parseStsMultipartIfNeeded,
  async (req, res) => {
  const stsStartedAt = Date.now();

  const stsLog = (stage, extra = {}) => {
    console.log(
      `[AUTODEAR][STS_SERVER][${stage}]`,
      {
        ms: Date.now() - stsStartedAt,
        ...extra,
      }
    );
  };

  try {
    stsLog("REQUEST_RECEIVED", {
      contentLength:
        req.headers["content-length"] || null,
    });

    if (!openai) {
      return res.status(500).json({
        ok: false,
        error: "OPENAI_API_KEY_NOT_CONFIGURED",
      });
    }

    const multipartFile =
      req.file || null;

    stsLog("BODY_DEBUG", {
      bodyType: typeof req.body,
      bodyKeys:
        req.body && typeof req.body === "object"
          ? Object.keys(req.body)
          : [],
      storageBucket:
        req.body?.storageBucket || null,
      storagePath:
        req.body?.storagePath || null,
      mimeType:
        req.body?.mimeType || null,
      hasImageBase64:
        Boolean(
          req.body?.imageBase64 ||
          req.body?.base64
        ),
    });

    const storageBucket = String(
      req.body?.storageBucket || ""
    ).trim();

    const storagePath = String(
      req.body?.storagePath || ""
    ).trim();

    let imageBase64 = multipartFile
      ? multipartFile.buffer.toString(
          "base64"
        )
      : String(
          req.body?.imageBase64 ||
          req.body?.base64 ||
          ""
        ).trim();

    let mimeType = multipartFile
      ? String(
          multipartFile.mimetype ||
          "image/jpeg"
        ).trim()
      : String(
          req.body?.mimeType ||
          "image/jpeg"
        ).trim();

    let storageDownloadedBytes = null;

    if (
      !imageBase64 &&
      storageBucket &&
      storagePath
    ) {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      if (storageBucket !== "ai-temp") {
        return res.status(400).json({
          ok: false,
          error:
            "STS_STORAGE_BUCKET_INVALID",
        });
      }

      if (
        storagePath.includes("..") ||
        storagePath.startsWith("/") ||
        !storagePath.endsWith(".jpg")
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "STS_STORAGE_PATH_INVALID",
        });
      }

      stsLog("STORAGE_DOWNLOAD_BEGIN", {
        storageBucket,
        storagePath,
      });

      const {
        data: storageFile,
        error: storageDownloadError,
      } = await supabase.storage
        .from(storageBucket)
        .download(storagePath);

      if (
        storageDownloadError ||
        !storageFile
      ) {
        stsLog("STORAGE_DOWNLOAD_FAILED", {
          storageBucket,
          storagePath,
          error:
            storageDownloadError?.message ||
            "FILE_MISSING",
        });

        return res.status(502).json({
          ok: false,
          error:
            "STS_STORAGE_DOWNLOAD_FAILED",
          details:
            storageDownloadError?.message ||
            "FILE_MISSING",
        });
      }

      const storageArrayBuffer =
        await storageFile.arrayBuffer();

      const storageBuffer =
        Buffer.from(storageArrayBuffer);

      storageDownloadedBytes =
        storageBuffer.length;

      imageBase64 =
        storageBuffer.toString("base64");

      mimeType =
        storageFile.type ||
        "image/jpeg";

      stsLog("STORAGE_DOWNLOAD_OK", {
        storageBucket,
        storagePath,
        bytes:
          storageDownloadedBytes,
        mimeType,
      });
    }

    const transport = multipartFile
      ? "multipart"
      : storageBucket && storagePath
        ? "supabase_storage"
        : "json_base64";

    stsLog("INPUT_READY", {
      transport,
      fileBytes:
        multipartFile?.size ||
        storageDownloadedBytes ||
        null,
      mimeType,
      storageBucket:
        transport === "supabase_storage"
          ? storageBucket
          : null,
      storagePath:
        transport === "supabase_storage"
          ? storagePath
          : null,
    });

    if (!imageBase64) {
      return res.status(400).json({
        ok: false,
        error: "STS_IMAGE_REQUIRED",
      });
    }

    if (
      ![
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/webp",
      ].includes(mimeType)
    ) {
      return res.status(400).json({
        ok: false,
        error: "STS_IMAGE_FORMAT_NOT_SUPPORTED",
      });
    }

    stsLog("IMAGE_READY", {
      mimeType,
      base64Chars: imageBase64.length,
      approxBytes: Math.round(
        imageBase64.length * 0.75
      ),
    });

    const dataUrl = imageBase64.startsWith("data:")
      ? imageBase64
      : `data:${mimeType};base64,${imageBase64}`;

    stsLog("OPENAI_BEGIN", {
      model:
        process.env.OPENAI_STS_MODEL ||
        "gpt-4o-mini",
    });

    const response = await openai.responses.create({
      model:
        process.env.OPENAI_STS_MODEL ||
        "gpt-4o-mini",

      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text:
                "Проанализируй фотографию российского свидетельства о регистрации транспортного средства (СТС). " +
                "Извлеки только данные, которые действительно видны. Ничего не выдумывай. " +
                "Верни строго JSON без markdown со следующими полями: " +
                '{"documentDetected":boolean,"vin":"","plate":"","brand":"","model":"","year":null,' +
                '"vehicleType":"","category":"","bodyNumber":"","chassisNumber":"","color":"","enginePowerHp":null,' +
                '"enginePowerKw":null,"engineDisplacementCc":null,"stsNumber":"","ownerName":"","confidence":"low|medium|high",' +
                '"warnings":[]}. ' +
                "VIN должен содержать 17 символов без пробелов. " +
                "Госномер верни без пробелов. " +
                "Если поле не читается — оставь пустую строку или null.",
            },
            {
              type: "input_image",
              image_url: dataUrl,
              detail: "low",
            },
          ],
        },
      ],

      max_output_tokens: 1200,
    });

    stsLog("OPENAI_DONE", {
      responseId: response?.id || null,
    });

    const rawText = String(
      response.output_text ||
      ""
    );

    stsLog("OUTPUT_RECEIVED", {
      outputChars: rawText.length,
    });

    let parsed = null;

    try {
      parsed = JSON.parse(
        cleanJsonText(rawText)
      );
    } catch (error) {
      console.error(
        "[AUTODEAR][STS_JSON_PARSE]",
        rawText
      );

      return res.status(502).json({
        ok: false,
        error: "STS_AI_INVALID_JSON",
      });
    }

    const vin = normalizeVin(
      parsed?.vin || ""
    );

    const plate = normalizeVehiclePlate(
      parsed?.plate || ""
    );

    const vehicle = {
      vin,
      plate,

      brand: String(
        parsed?.brand || ""
      ).trim(),

      model: String(
        parsed?.model || ""
      ).trim(),

      year:
        Number(parsed?.year || 0) ||
        null,

      vehicleType: String(
        parsed?.vehicleType || ""
      ).trim(),

      category: String(
        parsed?.category || ""
      ).trim(),

      bodyNumber: String(
        parsed?.bodyNumber || ""
      ).trim(),

      chassisNumber: String(
        parsed?.chassisNumber || ""
      ).trim(),

      color: String(
        parsed?.color || ""
      ).trim(),

      enginePowerHp:
        Number(
          parsed?.enginePowerHp || 0
        ) || null,

      enginePowerKw:
        Number(
          parsed?.enginePowerKw || 0
        ) || null,

      engineDisplacementCc:
        Number(
          parsed?.engineDisplacementCc || 0
        ) || null,

      stsNumber: String(
        parsed?.stsNumber || ""
      ).trim(),

      ownerName: String(
        parsed?.ownerName || ""
      ).trim(),
    };

    const hasUsefulData = Boolean(
      vehicle.vin ||
      vehicle.plate ||
      vehicle.brand ||
      vehicle.model
    );

    if (
      parsed?.documentDetected === false ||
      !hasUsefulData
    ) {
      return res.status(422).json({
        ok: false,
        error: "STS_NOT_RECOGNIZED",
        confidence:
          parsed?.confidence || "low",
        warnings: Array.isArray(
          parsed?.warnings
        )
          ? parsed.warnings
          : [],
      });
    }

    stsLog("RESPONSE_SENT", {
      ok: true,
      confidence:
        parsed?.confidence || "medium",
    });

    return res.json({
      ok: true,
      provider: "openai_vision",
      documentDetected: true,
      confidence:
        parsed?.confidence || "medium",
      vehicle,
      warnings: Array.isArray(
        parsed?.warnings
      )
        ? parsed.warnings
        : [],
    });
  } catch (error) {
    stsLog("ERROR", {
      message:
        error?.message ||
        String(error),
      name:
        error?.name || null,
    });

    console.error(
      "[AUTODEAR][STS_RECOGNITION]",
      error?.message || error
    );

    return res.status(500).json({
      ok: false,
      error:
        error?.message ||
        "STS_RECOGNITION_FAILED",
    });
  }
});


app.post("/api/vehicle/decode", async (req, res) => {
  try {
    const vin = normalizeVin(req.body?.vin);

    if (!vin) {
      return res.status(400).json({
        ok: false,
        error: "VIN_REQUIRED",
      });
    }

    if (vin.length !== 17) {
      return res.status(400).json({
        ok: false,
        error: "VIN_INVALID_LENGTH",
      });
    }

    const cacheKey = `free_decode:${vin}`;

    if (vehicleCheckCache.has(cacheKey)) {
      return res.json(vehicleCheckCache.get(cacheKey));
    }

    const url =
      `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/` +
      `${encodeURIComponent(vin)}?format=json`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "AUTODEAR/1.0",
      },
    });

    const json = await response.json().catch(() => null);

    if (!response.ok || !json) {
      return res.status(502).json({
        ok: false,
        error: `VPIC_HTTP_${response.status}`,
      });
    }

    const row = Array.isArray(json.Results)
      ? json.Results[0] || {}
      : {};

    const brand = String(row.Make || "").trim();
    const model = String(row.Model || "").trim();
    const year = Number(row.ModelYear || 0);
    const body = String(row.BodyClass || "").trim();
    const fuelRaw = String(row.FuelTypePrimary || "").trim();
    const transmissionRaw = String(row.TransmissionStyle || "").trim();

    const displacement = String(
      row.DisplacementL ||
      ""
    ).trim();

    const engineModel = String(
      row.EngineModel ||
      ""
    ).trim();

    const cylinders = String(
      row.EngineCylinders ||
      ""
    ).trim();

    const engineParts = [
      displacement
        ? `${displacement} л`
        : "",
      engineModel,
      cylinders
        ? `${cylinders} цил.`
        : "",
    ].filter(Boolean);

    const fieldsFound = [
      brand,
      model,
      year,
      body,
      fuelRaw,
      displacement,
      transmissionRaw,
    ].filter(Boolean).length;

    const providerErrorCode = String(
      row.ErrorCode || ""
    );

    const providerErrorText = String(
      row.ErrorText || ""
    );

    if (!brand && !model && !year) {
      return res.status(422).json({
        ok: false,
        error: "VIN_NOT_SUPPORTED_FREE",
        provider: "nhtsa_vpic",
        vin,
        fallbackRequired: true,
        diagnostic: {
          errorCode: providerErrorCode,
          errorText: providerErrorText,
          fieldsFound,
        },
      });
    }

    const result = {
      ok: true,
      provider: "nhtsa_vpic",
      vin,

      complete:
        Boolean(brand) &&
        Boolean(model) &&
        Boolean(year),

      confidence:
        fieldsFound >= 6
          ? "high"
          : fieldsFound >= 3
            ? "medium"
            : "low",

      vehicle: {
        brand,
        model,
        year: year || null,
        body,
        fuel: mapVpicFuel(fuelRaw),
        fuelRaw,
        transmission:
          mapVpicTransmission(transmissionRaw),
        transmissionRaw,
        engine: engineParts.join(" · "),
        displacement,
        engineModel,
        cylinders:
          cylinders
            ? Number(cylinders)
            : null,
        driveType: String(row.DriveType || "").trim(),
        manufacturer: String(
          row.Manufacturer ||
          row.ManufacturerName ||
          ""
        ).trim(),
        plantCountry: String(
          row.PlantCountry ||
          ""
        ).trim(),
      },

      diagnostic: {
        errorCode: providerErrorCode,
        errorText: providerErrorText,
        fieldsFound,
      },
    };

    vehicleCheckCache.set(cacheKey, result);

    return res.json(result);
  } catch (error) {
    console.error(
      "[AUTODEAR][FREE_VIN_DECODE]",
      error?.message || error
    );

    return res.status(500).json({
      ok: false,
      error:
        error?.message ||
        "VIN_DECODE_FAILED",
    });
  }
});


app.post("/api/vehicle-check/report", async (req, res) => {
  let vehicleCheckJobId = null;
  let vehicleCheckRequestId = "";
  let vehicleCheckAuthenticatedUserId = "";

  try {
    const authResult =
      await resolveAuthenticatedUser(req);

    const authenticatedUserId =
      String(
        authResult?.user?.id || ""
      ).trim();

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][AUTH]",
      {
        authenticated:
          Boolean(authenticatedUserId),
        userId:
          authenticatedUserId ||
          null,
        authError:
          authResult?.error ||
          null,
      }
    );

    if (!authenticatedUserId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    const token = process.env.AVTOVINCODE_TOKEN || "";
    const mode = String(req.body.mode || "").trim();

    const requestId =
      String(
        req.body.requestId || ""
      ).trim();

    vehicleCheckRequestId =
      requestId;

    vehicleCheckAuthenticatedUserId =
      authenticatedUserId;

    const reportType =
      String(
        req.body.reportType || "basic"
      )
        .trim()
        .toLowerCase();

    if (
      ![
        "basic",
        "extended",
        "maximum",
      ].includes(reportType)
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "INVALID_VEHICLE_REPORT_TYPE",
      });
    }

    const hasExtendedReport =
      reportType === "extended" ||
      reportType === "maximum";

    const hasMaximumReport =
      reportType === "maximum";

    if (!requestId) {
      return res.status(400).json({
        ok: false,
        error:
          "VEHICLE_CHECK_REQUEST_ID_REQUIRED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    const inputVin =
      String(
        req.body.vin || ""
      )
        .trim()
        .toUpperCase();

    const plate =
      String(
        req.body.plate ||
          req.body.gosnomer ||
          ""
      )
        .trim()
        .toUpperCase();

    /*
     * requestId делает запуск проверки
     * идемпотентным.
     *
     * Если приложение потеряет интернет,
     * закроется или повторит тот же запрос,
     * второй job для этой проверки
     * создавать нельзя.
     */
    const {
      data: existingJob,
      error: existingJobError,
    } = await supabase
      .from("vehicle_check_jobs")
      .select(
        [
          "id",
          "request_id",
          "user_id",
          "report_type",
          "mode",
          "vin",
          "plate",
          "status",
          "report_id",
          "error_code",
          "error_message",
          "created_at",
          "started_at",
          "completed_at",
          "updated_at",
        ].join(",")
      )
      .eq("request_id", requestId)
      .maybeSingle();

    if (existingJobError) {
      console.error(
        "[AUTODEAR][VEHICLE_CHECK][JOB_LOOKUP_ERROR]",
        {
          requestId,
          userId:
            authenticatedUserId,
          code:
            existingJobError.code,
          message:
            existingJobError.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "VEHICLE_CHECK_JOB_LOOKUP_ERROR",
      });
    }

    if (existingJob) {
      if (
        String(existingJob.user_id) !==
        authenticatedUserId
      ) {
        return res.status(403).json({
          ok: false,
          error:
            "VEHICLE_CHECK_REQUEST_ID_OWNER_MISMATCH",
        });
      }

      if (
        existingJob.report_type !==
          reportType ||
        existingJob.mode !== mode
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "VEHICLE_CHECK_REQUEST_ID_MISMATCH",
        });
      }

      console.log(
        "[AUTODEAR][VEHICLE_CHECK][JOB_REUSED]",
        {
          requestId,
          jobId:
            existingJob.id,
          status:
            existingJob.status,
          reportId:
            existingJob.report_id ||
            null,
        }
      );

      /*
       * Готовая проверка уже существует.
       * Позже здесь будем возвращать
       * сам сохранённый отчёт.
       */
      if (
        existingJob.status ===
          "completed" &&
        existingJob.report_id
      ) {
        const {
          data: existingReport,
          error: existingReportError,
        } = await supabase
          .from("vehicle_check_reports")
          .select("*")
          .eq(
            "id",
            existingJob.report_id
          )
          .eq(
            "user_id",
            authenticatedUserId
          )
          .maybeSingle();

        if (
          existingReportError ||
          !existingReport
        ) {
          console.error(
            "[AUTODEAR][VEHICLE_CHECK][REPORT_RESTORE_ERROR]",
            {
              requestId,
              reportId:
                existingJob.report_id,
              code:
                existingReportError?.code ||
                null,
              message:
                existingReportError?.message ||
                null,
            }
          );

          return res.status(500).json({
            ok: false,
            error:
              "VEHICLE_CHECK_REPORT_RESTORE_ERROR",
          });
        }

        return res.json({
          ok: true,
          restored: true,
          requestId,
          jobId:
            existingJob.id,
          reportId:
            existingReport.id,
          reportType:
            existingReport.report_type,
          vin:
            existingReport.vin,
          plate:
            existingReport.plate,
          provider:
            existingReport.provider,
          result:
            existingReport.normalized_json,
          raw:
            existingReport.raw_json,
          ai: {
            riskLevel:
              existingReport.risk_level,
            title:
              existingReport.risk_title,
            summary:
              existingReport.ai_summary,
          },
        });
      }

      /*
       * Один и тот же requestId уже
       * выполняется. Не запускаем
       * повторные платные запросы.
       */
      if (
        existingJob.status ===
          "queued" ||
        existingJob.status ===
          "processing"
      ) {
        return res.status(202).json({
          ok: true,
          pending: true,
          requestId,
          jobId:
            existingJob.id,
          status:
            existingJob.status,
        });
      }

      if (
        existingJob.status ===
        "failed"
      ) {
        return res.status(409).json({
          ok: false,
          requestId,
          jobId:
            existingJob.id,
          error:
            existingJob.error_code ||
            "VEHICLE_CHECK_JOB_FAILED",
          message:
            existingJob.error_message ||
            null,
        });
      }
    }

    const {
      data: createdJob,
      error: createJobError,
    } = await supabase
      .from("vehicle_check_jobs")
      .insert({
        request_id:
          requestId,
        user_id:
          authenticatedUserId,
        report_type:
          reportType,
        mode,
        vin:
          inputVin || null,
        plate:
          plate || null,
        status:
          "processing",
        started_at:
          new Date().toISOString(),
        updated_at:
          new Date().toISOString(),
      })
      .select(
        "id,request_id,status"
      )
      .single();

    if (
      createJobError ||
      !createdJob
    ) {
      /*
       * UNIQUE(request_id) защищает
       * даже от двух почти
       * одновременных запросов.
       */
      if (
        createJobError?.code ===
        "23505"
      ) {
        return res.status(202).json({
          ok: true,
          pending: true,
          requestId,
          status:
            "processing",
        });
      }

      console.error(
        "[AUTODEAR][VEHICLE_CHECK][JOB_CREATE_ERROR]",
        {
          requestId,
          userId:
            authenticatedUserId,
          code:
            createJobError?.code ||
            null,
          message:
            createJobError?.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "VEHICLE_CHECK_JOB_CREATE_ERROR",
      });
    }

    vehicleCheckJobId =
      createdJob.id;

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][JOB_CREATED]",
      {
        requestId,
        jobId:
          vehicleCheckJobId,
        userId:
          authenticatedUserId,
        reportType,
        mode,
      }
    );

    if (!token) {
      throw new Error(
        "AVTOVINCODE_TOKEN_NOT_CONFIGURED_ON_SERVER"
      );
    }

    const callAvtoVinCod = async (path) => {
      const url = `https://api.avtovincod.ru${path}`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });

      const json = await response.json().catch(() => null);

      if (
        response.status === 402 ||
        json?.code === "INSUFFICIENT_BALANCE"
      ) {
        const balanceError =
          new Error(
            "VEHICLE_CHECK_PROVIDER_BALANCE_LOW"
          );

        balanceError.code =
          "VEHICLE_CHECK_PROVIDER_BALANCE_LOW";

        throw balanceError;
      }

      if (!response.ok || !json) {
        throw new Error(
          json?.error ||
          json?.code ||
          `AVTOVINCODE_HTTP_${response.status}`
        );
      }

      if (json?.success === 0) {
        throw new Error(
          json?.error ||
          json?.code ||
          "AVTOVINCODE_REQUEST_FAILED"
        );
      }

      return json;
    };

    const callOptionalAvtoVinCod = async (
      path,
      sourceName
    ) => {
      const url =
        `https://api.avtovincod.ru${path}`;

      const startedAt = Date.now();

      console.log(
        "[AUTODEAR][VEHICLE_CHECK][SOURCE_BEGIN]",
        {
          source: sourceName,
        }
      );

      try {
        const response = await fetch(url, {
          method: "GET",
          headers: {
            Authorization:
              `Bearer ${token}`,
            Accept: "application/json",
          },
        });

        const json =
          await response
            .json()
            .catch(() => null);

        console.log(
          "[AUTODEAR][VEHICLE_CHECK][SOURCE_RESPONSE]",
          {
            source: sourceName,
            status: response.status,
            success:
              json?.success ?? null,
            ms:
              Date.now() - startedAt,
          }
        );

        if (
          response.status === 402 ||
          json?.code === "INSUFFICIENT_BALANCE"
        ) {
          console.error(
            "[AUTODEAR][PROVIDER_BALANCE][CRITICAL]",
            {
              provider:
                "avtovincode",
              source:
                sourceName,
              status:
                response.status,
              code:
                json?.code ||
                "INSUFFICIENT_BALANCE",
            }
          );

          return {
            success: 0,
            unavailable: true,
            providerBalanceLow: true,
            httpStatus:
              response.status,
            code:
              json?.code ||
              "INSUFFICIENT_BALANCE",
            error:
              "VEHICLE_CHECK_PROVIDER_BALANCE_LOW",
          };
        }

        if (!response.ok || !json) {
          return {
            success: 0,
            unavailable: true,
            httpStatus:
              response.status,
            code:
              json?.code || null,
            error:
              json?.error ||
              `AVTOVINCODE_HTTP_${response.status}`,
          };
        }

        return json;
      } catch (error) {
        console.warn(
          "[AUTODEAR][VEHICLE_CHECK][SOURCE_ERROR]",
          {
            source: sourceName,
            message:
              error?.message ||
              String(error),
            ms:
              Date.now() - startedAt,
          }
        );

        return {
          success: 0,
          unavailable: true,
          error:
            error?.message ||
            String(error),
        };
      }
    };

    let vin = inputVin;
    let numberResult = null;

    if (mode === "number") {
      if (!plate) {
        const error =
          new Error(
            "PLATE_REQUIRED"
          );

        error.code =
          "PLATE_REQUIRED";

        throw error;
      }

      numberResult = await callAvtoVinCod(`/gos2vin?plate=${encodeURIComponent(plate)}`);

      if (!numberResult?.success) {
        const error =
          new Error(
            numberResult?.error ||
              "VIN_BY_PLATE_NOT_FOUND"
          );

        error.code =
          "VIN_BY_PLATE_NOT_FOUND";

        throw error;
      }

      vin =
        numberResult?.vin ||
        numberResult?.record?.vin ||
        numberResult?.result?.vin ||
        numberResult?.result?.number2vin?.vin ||
        "";
    }

    if (!vin) {
      const error =
        new Error(
          "VIN_REQUIRED"
        );

      error.code =
        "VIN_REQUIRED";

      throw error;
    }

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][REPORT_TYPE]",
      {
        userId:
          authenticatedUserId,
        reportType,
        hasExtendedReport,
        hasMaximumReport,
        vin,
        plate:
          plate || null,
      }
    );

    const photoQuery =
      plate
        ? `plate=${encodeURIComponent(plate)}`
        : `vin=${encodeURIComponent(vin)}`;

    const [
      registration,
      score,
      accidents,
      mileage,
      pledge,
      elpts,
      taxi,
      sharing,
      leasing,
      photos,
    ] = await Promise.all([
      callAvtoVinCod(
        `/vin?vin=${encodeURIComponent(vin)}`
      ),

      callAvtoVinCod(
        `/score?vin=${encodeURIComponent(vin)}`
      ),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/accidents?vin=${encodeURIComponent(vin)}`,
            "accidents"
          )
        : Promise.resolve(null),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/probeg?vin=${encodeURIComponent(vin)}`,
            "mileage"
          )
        : Promise.resolve(null),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/pledge?vin=${encodeURIComponent(vin)}`,
            "pledge"
          )
        : Promise.resolve(null),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/elpts?vin=${encodeURIComponent(vin)}`,
            "elpts"
          )
        : Promise.resolve(null),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/taxi?vin=${encodeURIComponent(vin)}`,
            "taxi"
          )
        : Promise.resolve(null),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/sharing?vin=${encodeURIComponent(vin)}`,
            "sharing"
          )
        : Promise.resolve(null),

      hasExtendedReport
        ? callOptionalAvtoVinCod(
            `/lizing?vin=${encodeURIComponent(vin)}`,
            "leasing"
          )
        : Promise.resolve(null),

      hasMaximumReport
        ? callOptionalAvtoVinCod(
            `/nomerogram?${photoQuery}`,
            "photos"
          )
        : Promise.resolve(null),

    ]);

    const purchasedSources = [
      accidents,
      mileage,
      pledge,
      elpts,
      taxi,
      sharing,
      leasing,
      photos,
    ].filter(Boolean);

    const providerBalanceLow =
      purchasedSources.some(
        (source) =>
          source?.providerBalanceLow ===
          true
      );

    if (providerBalanceLow) {
      console.error(
        "[AUTODEAR][PROVIDER_BALANCE][VEHICLE_CHECK_BLOCKED]",
        {
          provider:
            "avtovincode",
          userId:
            authenticatedUserId,
          reportType,
          vin,
        }
      );

      const error =
        new Error(
          "VEHICLE_CHECK_PROVIDER_BALANCE_LOW"
        );

      error.code =
        "VEHICLE_CHECK_PROVIDER_BALANCE_LOW";

      throw error;
    }

    if (!registration?.success && !score?.success) {
      const error =
        new Error(
          registration?.error ||
            score?.error ||
            "VIN_CHECK_FAILED"
        );

      error.code =
        "VIN_CHECK_FAILED";

      throw error;
    }

    const registrationRecord = registration?.record || {};
    const scoreRecord = score?.record || {};
    const record = {
      ...registrationRecord,
      ...scoreRecord,
      regNumber: scoreRecord.regNumber || registrationRecord.regNumber || plate || null,
      pts: {
        ...(registrationRecord.pts || {}),
        ...(scoreRecord.pts || {}),
        num: scoreRecord?.pts?.num || registrationRecord?.pts?.num || null,
        date: scoreRecord?.pts?.date || registrationRecord?.pts?.date || null,
      },
      sts: {
        ...(registrationRecord.sts || {}),
        ...(scoreRecord.sts || {}),
        num: scoreRecord?.sts?.num || registrationRecord?.sts?.num || null,
        date: scoreRecord?.sts?.date || registrationRecord?.sts?.date || null,
      },
      ownershipPeriods:
        Array.isArray(scoreRecord.ownershipPeriods) && scoreRecord.ownershipPeriods.length
          ? scoreRecord.ownershipPeriods
          : registrationRecord.ownershipPeriods || [],
    };
    const ownershipPeriods = Array.isArray(record.ownershipPeriods)
      ? record.ownershipPeriods
      : [];

    const accidentRecords =
      Array.isArray(accidents?.records)
        ? accidents.records
        : [];

    const accidentsChecked =
      accidents?.success === 1;

    const hasAccidents =
      accidentsChecked
        ? Boolean(
            accidents?.hasAccidents ||
            accidentRecords.length > 0
          )
        : false;

    const accidentCount =
      accidentsChecked
        ? Number(
            accidents?.found ??
            accidentRecords.length
          )
        : 0;

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][ACCIDENTS]",
      {
        vin,
        success:
          accidents?.success ?? null,
        checked:
          accidentsChecked,
        hasAccidents:
          accidentsChecked
            ? hasAccidents
            : null,
        found:
          accidentsChecked
            ? accidentCount
            : null,
        notInArchive:
          Boolean(
            accidents?.notInArchive
          ),
        archival:
          Boolean(
            accidents?.archival
          ),
        checkedAt:
          accidents?.checkedAt ||
          null,
      }
    );

    const finalReport = {
      ok: true,
      provider: "avtovincode",
      reportType,
      vin,
      numberResult,
      raw: {
        registration,
        score,
        accidents,
        mileage,
        pledge,
        elpts,
        taxi,
        sharing,
        leasing,
        photos,
      },
      result: {
        gibdd: {
          vehicle: {
            vin: record.vin || vin,
            bodyNumber:
              record.bodyNumber || null,
            regNumber:
              record.regNumber ||
              plate ||
              null,
            model:
              record.model || null,
            year:
              record.year || null,
            color:
              record.color || null,

            engineVolume:
              record.engineVolume || null,
            powerHp:
              record.powerHp || null,
            powerKwt:
              record.powerKwt || null,
            engineNum:
              record.engineNum || null,
            engineType:
              record.engineType || null,

            vehicleType:
              record.vehicleType || null,
            vehicleTypeTAM:
              record.vehicleTypeTAM || null,
            category:
              record.category || null,

            ecologyClass:
              record.ecologyClass || null,
            manufacturer:
              record.manufacturer || null,

            transmissionType:
              record.transmissionType || null,
            driveUnitType:
              record.driveUnitType || null,
            wheelLocation:
              record.wheelLocation || null,

            approval:
              record.approval || null,

            maxWeight:
              record.maxWeight || null,
            weightWithoutLoading:
              record.weightWithoutLoading ||
              null,

            recordStatus:
              record.recordStatus || null,
            utilizStatus:
              record.utilizStatus || null,
            lastRegAction:
              record.lastRegAction || null,
          },
          pts: record.pts || null,
          sts: record.sts || null,
          ownershipPeriods,
          ownersCount: ownershipPeriods.length,
        },
        restrict: {
          items: score?.restrictions || [],
          restricted: Boolean(score?.status?.restricted),
        },
        dtp:
          accidentsChecked
            ? {
                available: true,
                archival:
                  Boolean(
                    accidents?.archival
                  ),
                dataNote:
                  accidents?.dataNote ||
                  null,
                checkedAt:
                  accidents?.checkedAt ||
                  null,
                hasAccidents,
                count:
                  accidentCount,
                items:
                  accidentRecords,
              }
            : null,
        wanted: {
          items: score?.searches || [],
          wanted: Boolean(score?.status?.wanted),
          specWanted: Boolean(score?.status?.spec_wanted),
        },

        mileage:
          hasExtendedReport && mileage
            ? {
                available:
                  mileage?.success === 1,
                found:
                  Number(
                    mileage?.found || 0
                  ),
                count:
                  Array.isArray(
                    mileage?.records
                  )
                    ? mileage.records.length
                    : Number(
                        mileage?.found || 0
                      ),
                items:
                  Array.isArray(
                    mileage?.records
                  )
                    ? mileage.records
                    : [],
              }
            : null,

        pledge:
          hasExtendedReport && pledge
            ? {
                available:
                  pledge?.success === 1,
                found:
                  Number(
                    pledge?.found || 0
                  ),
                pledged:
                  Number(
                    pledge?.found || 0
                  ) > 0,
                items:
                  Array.isArray(
                    pledge?.records
                  )
                    ? pledge.records
                    : [],
              }
            : null,

        elpts:
          hasExtendedReport && elpts
            ? {
                available:
                  elpts?.success === 1,
                found:
                  Number(
                    elpts?.found || 0
                  ),
                status:
                  elpts?.status || null,
                items:
                  Array.isArray(
                    elpts?.records
                  )
                    ? elpts.records
                    : [],
              }
            : null,

        taxi:
          hasExtendedReport && taxi
            ? {
                available:
                  taxi?.success === 1,
                found:
                  Number(
                    taxi?.found || 0
                  ),
                isTaxi:
                  Boolean(
                    taxi?.isTaxi
                  ),
                items:
                  Array.isArray(
                    taxi?.records
                  )
                    ? taxi.records
                    : [],
              }
            : null,

        sharing:
          hasExtendedReport && sharing
            ? {
                available:
                  sharing?.success === 1,
                found:
                  Number(
                    sharing?.found || 0
                  ),
                isCarsharing:
                  Boolean(
                    sharing?.isCarsharing
                  ),
                company:
                  sharing?.company || null,
                archival:
                  Boolean(
                    sharing?.archival
                  ) ||
                  String(
                    sharing?.dataNote || ""
                  )
                    .toLowerCase()
                    .includes("архив"),
                dataNote:
                  sharing?.dataNote || null,
                checkedAt:
                  sharing?.checkedAt || null,
                checkedBy:
                  sharing?.checkedBy || null,
                items:
                  Array.isArray(
                    sharing?.records
                  )
                    ? sharing.records
                    : [],
              }
            : null,

        leasing:
          hasExtendedReport && leasing
            ? {
                available:
                  leasing?.success === 1,
                found:
                  Number(
                    leasing?.found || 0
                  ),
                isLeasing:
                  Boolean(
                    leasing?.isLeasing
                  ),
                items:
                  Array.isArray(
                    leasing?.records
                  )
                    ? leasing.records
                    : [],
              }
            : null,

        photos:
          hasMaximumReport && photos
            ? {
                available:
                  photos?.success === 1,
                found:
                  Number(
                    photos?.totalPhotos ??
                    photos?.found ??
                    0
                  ),
                count:
                  Array.isArray(
                    photos?.photos
                  )
                    ? photos.photos.length
                    : Number(
                        photos?.totalPhotos ??
                        photos?.found ??
                        0
                      ),
                regNumber:
                  photos?.regNumber ||
                  plate ||
                  null,
                items:
                  Array.isArray(
                    photos?.photos
                  )
                    ? photos.photos
                    : Array.isArray(
                        photos?.records
                      )
                      ? photos.records
                      : Array.isArray(
                          photos?.items
                        )
                        ? photos.items
                        : [],
              }
            : null,

      },
      ai: {
        riskLevel:
          score?.status?.restricted ||
          score?.status?.wanted ||
          score?.status?.spec_wanted
            ? "high"
            : hasAccidents ||
                ownershipPeriods.length >= 6
              ? "medium"
              : "low",

        title:
          score?.status?.restricted ||
          score?.status?.wanted ||
          score?.status?.spec_wanted
            ? "Высокий риск"
            : hasAccidents ||
                ownershipPeriods.length >= 6
              ? "Средний риск"
              : "Низкий риск",

        summary:
          score?.status?.restricted ||
          score?.status?.wanted ||
          score?.status?.spec_wanted
            ? "Найдены ограничения или признаки розыска. Такой автомобиль нельзя покупать без дополнительной юридической проверки."
            : hasAccidents
              ? `В доступном архиве найдены сведения о ДТП: ${accidentCount}. Ограничений и признаков розыска не найдено. Перед покупкой рекомендуется изучить даты и характер повреждений.`
              : ownershipPeriods.length >= 6
                ? `Ограничений и розыска не найдено, но у автомобиля много периодов владения: ${ownershipPeriods.length}. Перед покупкой стоит проверить пробег, ДТП и сервисную историю.`
                : "Ограничений и розыска не найдено. По доступным данным критических рисков не видно.",
      },
    };

    /*
     * Сначала сохраняем готовый отчёт на сервере.
     *
     * Это принципиально важно:
     * результат проверки не зависит от того,
     * дождалось ли приложение HTTP-ответа.
     */
    const {
      data: savedReport,
      error: savedReportError,
    } = await supabase
      .from("vehicle_check_reports")
      .insert({
        user_id:
          authenticatedUserId,
        vin:
          record.vin ||
          vin ||
          null,
        plate:
          record.regNumber ||
          plate ||
          null,
        provider:
          "avtovincode",
        price:
          0,
        status:
          "success",
        report_type:
          reportType,
        report_version:
          1,
        risk_level:
          finalReport?.ai?.riskLevel ||
          null,
        risk_title:
          finalReport?.ai?.title ||
          null,
        ai_summary:
          finalReport?.ai?.summary ||
          null,
        normalized_json:
          finalReport?.result ||
          {},
        raw_json:
          finalReport?.raw ||
          {},
        completed_at:
          new Date().toISOString(),
      })
      .select("*")
      .single();

    if (
      savedReportError ||
      !savedReport
    ) {
      console.error(
        "[AUTODEAR][VEHICLE_CHECK][REPORT_SAVE_ERROR]",
        {
          requestId,
          jobId:
            vehicleCheckJobId,
          userId:
            authenticatedUserId,
          reportType,
          code:
            savedReportError?.code ||
            null,
          message:
            savedReportError?.message ||
            null,
        }
      );

      throw new Error(
        "VEHICLE_CHECK_REPORT_SAVE_ERROR"
      );
    }

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][REPORT_SAVED]",
      {
        requestId,
        jobId:
          vehicleCheckJobId,
        reportId:
          savedReport.id,
        userId:
          authenticatedUserId,
        reportType,
      }
    );

    /*
     * Списываем ровно одну проверку.
     *
     * RPC уже идемпотентна:
     * operation_key = consume:<report_id>.
     */
    const {
      data: consumeResult,
      error: consumeError,
    } = await supabase.rpc(
      "autodear_consume_vehicle_report",
      {
        p_user_id:
          authenticatedUserId,
        p_report_type:
          reportType,
        p_report_id:
          savedReport.id,
      }
    );

    if (consumeError) {
      console.error(
        "[AUTODEAR][VEHICLE_CHECK][CONSUME_ERROR]",
        {
          requestId,
          jobId:
            vehicleCheckJobId,
          reportId:
            savedReport.id,
          userId:
            authenticatedUserId,
          reportType,
          code:
            consumeError.code ||
            null,
          message:
            consumeError.message ||
            null,
        }
      );

      throw new Error(
        consumeError.message ||
          "VEHICLE_REPORT_CONSUME_ERROR"
      );
    }

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][CONSUMED]",
      {
        requestId,
        jobId:
          vehicleCheckJobId,
        reportId:
          savedReport.id,
        reportType,
        result:
          consumeResult ||
          null,
      }
    );

    /*
     * Только после сохранения отчёта
     * и успешного списания кредита
     * проверка считается завершённой.
     */
    const {
      error: completeJobError,
    } = await supabase
      .from("vehicle_check_jobs")
      .update({
        status:
          "completed",
        report_id:
          savedReport.id,
        completed_at:
          new Date().toISOString(),
        updated_at:
          new Date().toISOString(),
        error_code:
          null,
        error_message:
          null,
      })
      .eq(
        "id",
        vehicleCheckJobId
      )
      .eq(
        "user_id",
        authenticatedUserId
      );

    if (completeJobError) {
      console.error(
        "[AUTODEAR][VEHICLE_CHECK][JOB_COMPLETE_ERROR]",
        {
          requestId,
          jobId:
            vehicleCheckJobId,
          reportId:
            savedReport.id,
          code:
            completeJobError.code ||
            null,
          message:
            completeJobError.message ||
            null,
        }
      );

      throw new Error(
        "VEHICLE_CHECK_JOB_COMPLETE_ERROR"
      );
    }

    console.log(
      "[AUTODEAR][VEHICLE_CHECK][JOB_COMPLETED]",
      {
        requestId,
        jobId:
          vehicleCheckJobId,
        reportId:
          savedReport.id,
        reportType,
      }
    );

    const responseReport = {
      ...finalReport,
      requestId,
      jobId:
        vehicleCheckJobId,
      reportId:
        savedReport.id,
      saved:
        true,
    };

    return res.json(
      responseReport
    );
  } catch (error) {
    console.error(
      "[AUTODEAR][VEHICLE_CHECK] error:",
      error
    );

    const vehicleCheckErrorCode =
      String(
        error?.code ||
        error?.message ||
        "VEHICLE_CHECK_UNKNOWN_ERROR"
      ).slice(0, 500);

    const vehicleCheckErrorMessage =
      String(
        error?.message ||
        error ||
        "Неизвестная ошибка проверки автомобиля"
      ).slice(0, 2000);

    if (
      vehicleCheckJobId &&
      supabase
    ) {
      try {
        const {
          error: failJobError,
        } = await supabase
          .from("vehicle_check_jobs")
          .update({
            status: "failed",
            error_code:
              vehicleCheckErrorCode,
            error_message:
              vehicleCheckErrorMessage,
            completed_at:
              new Date().toISOString(),
            updated_at:
              new Date().toISOString(),
          })
          .eq(
            "id",
            vehicleCheckJobId
          )
          .eq(
            "status",
            "processing"
          );

        if (failJobError) {
          console.error(
            "[AUTODEAR][VEHICLE_CHECK][JOB_FAIL_UPDATE_ERROR]",
            {
              requestId:
                vehicleCheckRequestId ||
                null,
              jobId:
                vehicleCheckJobId,
              userId:
                vehicleCheckAuthenticatedUserId ||
                null,
              code:
                failJobError.code ||
                null,
              message:
                failJobError.message ||
                null,
            }
          );
        } else {
          console.log(
            "[AUTODEAR][VEHICLE_CHECK][JOB_FAILED]",
            {
              requestId:
                vehicleCheckRequestId ||
                null,
              jobId:
                vehicleCheckJobId,
              userId:
                vehicleCheckAuthenticatedUserId ||
                null,
              errorCode:
                vehicleCheckErrorCode,
            }
          );
        }
      } catch (failJobException) {
        console.error(
          "[AUTODEAR][VEHICLE_CHECK][JOB_FAIL_EXCEPTION]",
          failJobException
        );
      }
    }

    if (
      error?.code ===
        "VEHICLE_CHECK_PROVIDER_BALANCE_LOW" ||
      error?.message ===
        "VEHICLE_CHECK_PROVIDER_BALANCE_LOW"
    ) {
      console.error(
        "[AUTODEAR][PROVIDER_BALANCE][VEHICLE_CHECK_BLOCKED]",
        {
          provider:
            "avtovincode",
        }
      );

      return res.status(503).json({
        ok: false,
        error:
          "VEHICLE_CHECK_PROVIDER_BALANCE_LOW",
      });
    }

    return res.status(500).json({
      ok: false,
      error:
        error?.message ||
        "VEHICLE_CHECK_UNKNOWN_ERROR",
    });
  }
});





app.post("/api/payments/ckassa/create", async (req, res) => {
  try {
    const apiLoginAuthorization = String(
      process.env.ApiLoginAuthorization || ""
    ).trim();

    const apiAuthorization = String(
      process.env.ApiAutorization ||
      process.env.ApiAuthorization ||
      ""
    ).trim();

    const servCode = String(
      process.env.servCode || ""
    ).trim();

    if (
      !apiLoginAuthorization ||
      !apiAuthorization ||
      !servCode
    ) {
      console.error(
        "[AUTODEAR][CKASSA][CONFIG_MISSING]",
        {
          hasApiLoginAuthorization:
            Boolean(apiLoginAuthorization),
          hasApiAuthorization:
            Boolean(apiAuthorization),
          hasServCode:
            Boolean(servCode),
        }
      );

      return res.status(500).json({
        ok: false,
        error: "CKASSA_CONFIG_MISSING",
      });
    }

    const email = String(
      req.body?.email || ""
    )
      .trim()
      .toLowerCase();

    const purpose = String(
      req.body?.purpose || ""
    ).trim();

    const targetId = String(
      req.body?.targetId || ""
    ).trim();

    const paymentMethod = String(
      req.body?.paymentMethod || "sbp"
    ).trim();

    const requestedWalletType = String(
      req.body?.walletType || ""
    )
      .trim()
      .toLowerCase();

    let amountKopecks = Number(
      req.body?.amountKopecks
    );

    const allowedPurposes = [
      "wallet_topup",
      "ads_wallet_topup",
      "vehicle_report_package",
    ];

    if (
      !allowedPurposes.includes(purpose) ||
      !targetId
    ) {
      return res.status(400).json({
        ok: false,
        error: "INVALID_PAYMENT_REQUEST",
      });
    }

    let vehicleReportOrder = null;

    if (purpose === "ads_wallet_topup") {
      const adsUser =
        await requireAdsAuthUser(req);

      if (
        String(adsUser.id) !==
        targetId
      ) {
        return res.status(403).json({
          ok: false,
          error:
            "ADS_WALLET_TOPUP_FORBIDDEN",
        });
      }
    }

    if (purpose === "vehicle_report_package") {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      const reportType = String(
        req.body?.reportType || ""
      )
        .trim()
        .toLowerCase();

      const quantity = Number(
        req.body?.quantity
      );

      if (
        ![
          "basic",
          "extended",
          "maximum",
        ].includes(reportType) ||
        !Number.isInteger(quantity) ||
        quantity <= 0
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "INVALID_VEHICLE_REPORT_PACKAGE",
        });
      }

      const {
        data: product,
        error: productError,
      } = await supabase
        .from("vehicle_report_products")
        .select(
          "id,report_type,quantity,unit_price_kopecks,total_price_kopecks,is_active"
        )
        .eq("report_type", reportType)
        .eq("quantity", quantity)
        .eq("is_active", true)
        .maybeSingle();

      if (productError) {
        console.error(
          "[AUTODEAR][VEHICLE_REPORT][PRODUCT_ERROR]",
          {
            reportType,
            quantity,
            code: productError.code,
            message: productError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "VEHICLE_REPORT_PRODUCT_ERROR",
        });
      }

      if (!product) {
        return res.status(404).json({
          ok: false,
          error:
            "VEHICLE_REPORT_PRODUCT_NOT_FOUND",
        });
      }

      amountKopecks = Number(
        product.total_price_kopecks
      );

      if (
        !Number.isInteger(amountKopecks) ||
        amountKopecks <= 0
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "INVALID_VEHICLE_REPORT_PRODUCT_PRICE",
        });
      }

      const {
        data: order,
        error: orderError,
      } = await supabase
        .from("vehicle_report_orders")
        .insert({
          user_id: targetId,
          product_id: product.id,
          report_type: product.report_type,
          quantity: product.quantity,
          unit_price_kopecks:
            Number(
              product.unit_price_kopecks
            ),
          total_price_kopecks:
            amountKopecks,
          status: "pending",
        })
        .select(
          "id,user_id,product_id,report_type,quantity,unit_price_kopecks,total_price_kopecks,status"
        )
        .single();

      if (orderError || !order) {
        console.error(
          "[AUTODEAR][VEHICLE_REPORT][ORDER_CREATE_ERROR]",
          {
            targetId,
            reportType,
            quantity,
            code:
              orderError?.code || null,
            message:
              orderError?.message || null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "VEHICLE_REPORT_ORDER_CREATE_ERROR",
        });
      }

      vehicleReportOrder = order;

      console.log(
        "[AUTODEAR][VEHICLE_REPORT][ORDER_CREATED]",
        {
          orderId: order.id,
          userId: targetId,
          reportType:
            order.report_type,
          quantity:
            order.quantity,
          amountKopecks,
        }
      );
    } else {
      const minimumAmountKopecks =
        purpose === "ads_wallet_topup"
          ? 50000
          : 5000;

      if (
        !Number.isInteger(amountKopecks) ||
        amountKopecks < minimumAmountKopecks
      ) {
        return res.status(400).json({
          ok: false,
          error: "INVALID_PAYMENT_REQUEST",
        });
      }
    }

    const payload = {
      servCode,
      startPaySelect: true,
      invType: "READ_ONLY",
      amount: amountKopecks,
      properties: [
        email,
      ],
    };

    console.log(
      "[AUTODEAR][CKASSA][CREATE_REQUEST]",
      {
        amountKopecks,
        purpose,
        targetId,
        paymentMethod,
        hasEmail: Boolean(email),
        servCode,
      }
    );

    const controller =
      new AbortController();

    const timeout =
      setTimeout(() => {
        controller.abort();
      }, 60000);

    let ckassaResponse;

    try {
      ckassaResponse = await fetch(
        "https://api2.ckassa.ru/api-shop/rs/open/invoice/create2",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/plain, application/json",
            ApiLoginAuthorization:
              apiLoginAuthorization,
            ApiAuthorization:
              apiAuthorization,
          },
          body:
            JSON.stringify(payload),
          signal:
            controller.signal,
        }
      );
    } finally {
      clearTimeout(timeout);
    }

    const raw = String(
      await ckassaResponse.text()
    ).trim();

    if (!ckassaResponse.ok) {
      console.error(
        "[AUTODEAR][CKASSA][CREATE_FAILED]",
        {
          status:
            ckassaResponse.status,
          body:
            raw.slice(0, 1000),
        }
      );

      return res.status(502).json({
        ok: false,
        error: "CKASSA_CREATE_FAILED",
        providerStatus:
          ckassaResponse.status,
      });
    }

    let paymentUrl = raw;

    if (
      raw.startsWith('"') &&
      raw.endsWith('"')
    ) {
      try {
        paymentUrl =
          JSON.parse(raw);
      } catch {}
    }

    paymentUrl = String(
      paymentUrl || ""
    ).trim();

    if (
      !paymentUrl.startsWith(
        "https://"
      )
    ) {
      console.error(
        "[AUTODEAR][CKASSA][INVALID_PAYMENT_URL]",
        {
          body:
            raw.slice(0, 1000),
        }
      );

      return res.status(502).json({
        ok: false,
        error:
          "CKASSA_INVALID_PAYMENT_URL",
      });
    }

    if (!supabase) {
      console.error(
        "[AUTODEAR][CKASSA][PAYMENT_REGISTRY_UNAVAILABLE]"
      );

      return res.status(500).json({
        ok: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    const walletType =
      purpose === "ads_wallet_topup"
        ? "ads"
        : purpose ===
          "vehicle_report_package"
        ? "vehicle_report"
        : requestedWalletType === "business"
        ? "business"
        : "personal";

    const paymentTargetId =
      purpose ===
        "vehicle_report_package"
        ? vehicleReportOrder?.id
        : targetId;

    if (!paymentTargetId) {
      return res.status(500).json({
        ok: false,
        error:
          "PAYMENT_TARGET_ID_NOT_RESOLVED",
      });
    }

    const paymentRecord = {
      provider: "ckassa",
      purpose,
      target_id: paymentTargetId,
      wallet_type: walletType,
      email,
      amount_kopecks: amountKopecks,
      payment_method: paymentMethod,
      invoice_url: paymentUrl,
      status: "pending",
    };

    const {
      data: storedPayment,
      error: paymentStoreError,
    } = await supabase
      .from("ckassa_payments")
      .upsert(
        paymentRecord,
        {
          onConflict: "invoice_url",
          ignoreDuplicates: false,
        }
      )
      .select(
        "id,purpose,target_id,wallet_type,amount_kopecks,status,created_at"
      )
      .single();

    if (paymentStoreError) {
      console.error(
        "[AUTODEAR][CKASSA][PAYMENT_REGISTRY_ERROR]",
        {
          code: paymentStoreError.code,
          message: paymentStoreError.message,
          details: paymentStoreError.details,
        }
      );

      return res.status(500).json({
        ok: false,
        error: "PAYMENT_REGISTRY_ERROR",
      });
    }

    if (
      purpose ===
        "vehicle_report_package" &&
      vehicleReportOrder
    ) {
      const {
        error: orderPaymentError,
      } = await supabase
        .from("vehicle_report_orders")
        .update({
          ckassa_payment_id:
            storedPayment.id,
          updated_at:
            new Date().toISOString(),
        })
        .eq(
          "id",
          vehicleReportOrder.id
        )
        .eq(
          "user_id",
          targetId
        );

      if (orderPaymentError) {
        console.error(
          "[AUTODEAR][VEHICLE_REPORT][ORDER_PAYMENT_LINK_ERROR]",
          {
            orderId:
              vehicleReportOrder.id,
            paymentId:
              storedPayment.id,
            code:
              orderPaymentError.code,
            message:
              orderPaymentError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "VEHICLE_REPORT_ORDER_PAYMENT_LINK_ERROR",
        });
      }

      console.log(
        "[AUTODEAR][VEHICLE_REPORT][ORDER_PAYMENT_LINKED]",
        {
          orderId:
            vehicleReportOrder.id,
          paymentId:
            storedPayment.id,
        }
      );
    }

    console.log(
      "[AUTODEAR][CKASSA][PAYMENT_REGISTERED]",
      {
        paymentId: storedPayment?.id || null,
        purpose,
        targetId,
        amountKopecks,
        status: storedPayment?.status || "pending",
      }
    );

    console.log(
      "[AUTODEAR][CKASSA][CREATE_OK]",
      {
        amountKopecks,
        targetId,
        paymentId:
          storedPayment?.id || null,
        paymentUrlHost:
          (() => {
            try {
              return new URL(
                paymentUrl
              ).host;
            } catch {
              return null;
            }
          })(),
      }
    );

    return res.json({
      ok: true,
      paymentUrl,
      paymentId:
        storedPayment?.id || null,
      orderId:
        vehicleReportOrder?.id || null,
      amountKopecks,
    });
  } catch (error) {
    const status =
      Number(
        error?.statusCode ||
        (
          error?.name ===
          "AbortError"
            ? 504
            : 500
        )
      );

    console.error(
      "[AUTODEAR][CKASSA][CREATE_ERROR]",
      error
    );

    return res.status(status).json({
      ok: false,
      error:
        error?.name ===
        "AbortError"
          ? "CKASSA_TIMEOUT"
          : error?.message ||
            "CKASSA_CREATE_ERROR",
    });
  }
});



app.get("/api/payments/ckassa/callback", (req, res) => {
  return res.json({
    ok: true,
    service: "AUTODEAR CKassa callback",
    ready: true,
  });
});


app.post("/api/payments/ckassa/callback", async (req, res) => {
  try {
    if (!supabase) {
      console.error(
        "[AUTODEAR][CKASSA][CALLBACK_SUPABASE_UNAVAILABLE]"
      );

      return res.status(500).json({
        ok: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    const regPayNum = String(
      req.body?.regPayNum || ""
    ).trim();

    const providerState = String(
      req.body?.state || ""
    )
      .trim()
      .toUpperCase();

    const callbackAmountKopecks = Number(
      req.body?.amount
    );

    const callbackProperty =
      req.body?.property ||
      req.body?.map ||
      null;

    let callbackEmail = "";

    if (
      callbackProperty &&
      typeof callbackProperty === "object"
    ) {
      for (const value of Object.values(
        callbackProperty
      )) {
        const candidate = String(
          value || ""
        )
          .trim()
          .toLowerCase();

        if (candidate.includes("@")) {
          callbackEmail = candidate;
          break;
        }
      }
    }

    console.log(
      "[AUTODEAR][CKASSA][CALLBACK_RECEIVED]",
      {
        regPayNum,
        providerState,
        callbackAmountKopecks,
        hasEmail: Boolean(callbackEmail),
      }
    );

    if (
      !regPayNum ||
      !providerState ||
      !Number.isInteger(
        callbackAmountKopecks
      ) ||
      callbackAmountKopecks <= 0
    ) {
      console.error(
        "[AUTODEAR][CKASSA][CALLBACK_INVALID]",
        {
          regPayNum,
          providerState,
          callbackAmountKopecks,
        }
      );

      return res.status(400).json({
        ok: false,
        error: "INVALID_CKASSA_CALLBACK",
      });
    }

    let paymentQuery = supabase
      .from("ckassa_payments")
      .select(
        "id,purpose,target_id,wallet_type,email,amount_kopecks,status,reg_pay_num,created_at"
      )
      .eq(
        "amount_kopecks",
        callbackAmountKopecks
      )
      .in(
        "status",
        [
          "pending",
          "processing",
          "paid",
          "credited",
        ]
      )
      .order(
        "created_at",
        {
          ascending: false,
        }
      )
      .limit(10);

    if (callbackEmail) {
      paymentQuery =
        paymentQuery.eq(
          "email",
          callbackEmail
        );
    }

    const {
      data: candidatePayments,
      error: candidateError,
    } = await paymentQuery;

    if (candidateError) {
      console.error(
        "[AUTODEAR][CKASSA][CALLBACK_LOOKUP_ERROR]",
        {
          code: candidateError.code,
          message:
            candidateError.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "CKASSA_CALLBACK_LOOKUP_ERROR",
      });
    }

    const candidates =
      Array.isArray(candidatePayments)
        ? candidatePayments
        : [];

    let payment = null;

    const alreadyBound =
      candidates.find(
        (item) =>
          String(
            item.reg_pay_num || ""
          ) === regPayNum
      );

    if (alreadyBound) {
      payment = alreadyBound;
    } else if (
      candidates.length === 1
    ) {
      payment = candidates[0];
    } else {
      const pendingCandidates =
        candidates.filter(
          (item) =>
            item.status ===
              "pending" ||
            item.status ===
              "processing"
        );

      if (
        pendingCandidates.length === 1
      ) {
        payment =
          pendingCandidates[0];
      }
    }

    if (!payment) {
      console.error(
        "[AUTODEAR][CKASSA][CALLBACK_PAYMENT_NOT_FOUND]",
        {
          regPayNum,
          callbackAmountKopecks,
          callbackEmail:
            callbackEmail || null,
          candidates:
            candidates.length,
        }
      );

      return res.status(404).json({
        ok: false,
        error:
          "CKASSA_PAYMENT_NOT_FOUND",
      });
    }

    if (
      Number(payment.amount_kopecks) !==
      callbackAmountKopecks
    ) {
      console.error(
        "[AUTODEAR][CKASSA][CALLBACK_AMOUNT_MISMATCH]",
        {
          paymentId:
            payment.id,
          expected:
            payment.amount_kopecks,
          received:
            callbackAmountKopecks,
        }
      );

      return res.status(400).json({
        ok: false,
        error:
          "CKASSA_AMOUNT_MISMATCH",
      });
    }

    const creditRpcName =
      payment.purpose ===
        "vehicle_report_package"
        ? "autodear_credit_vehicle_report_ckassa_payment"
        : "autodear_credit_ckassa_payment";

    console.log(
      "[AUTODEAR][CKASSA][CREDIT_ROUTE]",
      {
        paymentId:
          payment.id,
        purpose:
          payment.purpose,
        rpc:
          creditRpcName,
      }
    );

    const {
      data: creditResult,
      error: creditError,
    } = await supabase.rpc(
      creditRpcName,
      {
        p_payment_id:
          payment.id,
        p_reg_pay_num:
          regPayNum,
        p_provider_state:
          providerState,
        p_callback_payload:
          req.body || {},
      }
    );

    if (creditError) {
      console.error(
        "[AUTODEAR][CKASSA][CALLBACK_CREDIT_ERROR]",
        {
          paymentId:
            payment.id,
          regPayNum,
          code:
            creditError.code,
          message:
            creditError.message,
          details:
            creditError.details,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "CKASSA_CREDIT_ERROR",
      });
    }

    console.log(
      "[AUTODEAR][CKASSA][CALLBACK_OK]",
      {
        paymentId:
          payment.id,
        regPayNum,
        providerState,
        result:
          creditResult,
      }
    );

    return res.status(200).json({
      ok: true,
      paymentId:
        payment.id,
      result:
        creditResult,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][CKASSA][CALLBACK_ERROR]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        error?.message ||
        "CKASSA_CALLBACK_ERROR",
    });
  }
});



app.post("/api/payments/ckassa/sync-new", async (req, res) => {
  try {
    const expectedSyncKey = String(
      process.env.CKASSA_SYNC_KEY || ""
    ).trim();

    const receivedSyncKey = String(
      req.headers["x-autodear-sync-key"] || ""
    ).trim();

    if (
      !expectedSyncKey ||
      !receivedSyncKey ||
      receivedSyncKey !== expectedSyncKey
    ) {
      return res.status(401).json({
        ok: false,
        error: "UNAUTHORIZED",
      });
    }

    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    const apiLoginAuthorization = String(
      process.env.ApiLoginAuthorization || ""
    ).trim();

    const apiAuthorization = String(
      process.env.ApiAutorization ||
      process.env.ApiAuthorization ||
      ""
    ).trim();

    if (
      !apiLoginAuthorization ||
      !apiAuthorization
    ) {
      return res.status(500).json({
        ok: false,
        error: "CKASSA_CONFIG_MISSING",
      });
    }

    console.log(
      "[AUTODEAR][CKASSA][SYNC_NEW_BEGIN]"
    );

    const controller =
      new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      60000
    );

    let ckassaResponse;

    try {
      ckassaResponse = await fetch(
        "https://api2.ckassa.ru/api-shop/rs/open/payments/new",
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            ApiLoginAuthorization:
              apiLoginAuthorization,
            ApiAuthorization:
              apiAuthorization,
          },
          signal: controller.signal,
        }
      );
    } finally {
      clearTimeout(timeout);
    }

    const raw = String(
      await ckassaResponse.text()
    ).trim();

    if (!ckassaResponse.ok) {
      console.error(
        "[AUTODEAR][CKASSA][SYNC_NEW_PROVIDER_ERROR]",
        {
          status: ckassaResponse.status,
          body: raw.slice(0, 600),
        }
      );

      return res.status(502).json({
        ok: false,
        error: "CKASSA_SYNC_PROVIDER_ERROR",
        providerStatus:
          ckassaResponse.status,
      });
    }

    let providerData;

    try {
      providerData = raw
        ? JSON.parse(raw)
        : {};
    } catch {
      console.error(
        "[AUTODEAR][CKASSA][SYNC_NEW_INVALID_JSON]"
      );

      return res.status(502).json({
        ok: false,
        error: "CKASSA_SYNC_INVALID_JSON",
      });
    }

    /*
     * Open API документирует:
     * {
     *   payments: [...]
     * }
     *
     * Оставляем также поддержку массива,
     * если провайдер вернёт его напрямую.
     */
    const payments = Array.isArray(
      providerData
    )
      ? providerData
      : Array.isArray(
          providerData?.payments
        )
      ? providerData.payments
      : [];

    const summary = {
      fetched: payments.length,
      matched: 0,
      credited: 0,
      duplicate: 0,
      notPaid: 0,
      ambiguous: 0,
      notFound: 0,
      invalid: 0,
      errors: 0,
    };

    for (const providerPayment of payments) {
      const regPayNum = String(
        providerPayment?.regPayNum || ""
      ).trim();

      const providerState = String(
        providerPayment?.state || ""
      )
        .trim()
        .toUpperCase();

      const amountKopecks = Number(
        providerPayment?.amount
      );

      if (
        !regPayNum ||
        !providerState ||
        !Number.isInteger(
          amountKopecks
        ) ||
        amountKopecks <= 0
      ) {
        summary.invalid += 1;
        continue;
      }

      let email = "";

      const properties =
        providerPayment?.properties;

      if (Array.isArray(properties)) {
        for (const item of properties) {
          const candidate = String(
            item?.value || ""
          )
            .trim()
            .toLowerCase();

          if (candidate.includes("@")) {
            email = candidate;
            break;
          }
        }
      } else if (
        properties &&
        typeof properties === "object"
      ) {
        for (const value of Object.values(
          properties
        )) {
          const candidate = String(
            value || ""
          )
            .trim()
            .toLowerCase();

          if (candidate.includes("@")) {
            email = candidate;
            break;
          }
        }
      }

      /*
       * Сначала ищем уже связанный regPayNum.
       */
      const {
        data: boundPayment,
        error: boundError,
      } = await supabase
        .from("ckassa_payments")
        .select(
          "id,email,amount_kopecks,status,reg_pay_num"
        )
        .eq(
          "reg_pay_num",
          regPayNum
        )
        .maybeSingle();

      if (boundError) {
        summary.errors += 1;
        continue;
      }

      let localPayment =
        boundPayment || null;

      /*
       * Если regPayNum ещё не привязан,
       * ищем pending по сумме + email.
       *
       * При нескольких совпадениях ничего
       * автоматически не начисляем.
       */
      if (!localPayment) {
        let pendingQuery = supabase
          .from("ckassa_payments")
          .select(
            "id,email,amount_kopecks,status,reg_pay_num,created_at"
          )
          .eq(
            "amount_kopecks",
            amountKopecks
          )
          .in(
            "status",
            [
              "pending",
              "processing",
              "paid",
            ]
          )
          .order(
            "created_at",
            {
              ascending: false,
            }
          )
          .limit(10);

        if (email) {
          pendingQuery =
            pendingQuery.eq(
              "email",
              email
            );
        }

        const {
          data: pendingPayments,
          error: pendingError,
        } = await pendingQuery;

        if (pendingError) {
          summary.errors += 1;
          continue;
        }

        const candidates =
          Array.isArray(pendingPayments)
            ? pendingPayments
            : [];

        if (candidates.length === 0) {
          summary.notFound += 1;

          console.warn(
            "[AUTODEAR][CKASSA][SYNC_NEW_NOT_FOUND]",
            {
              regPayNum,
              providerState,
              amountKopecks,
              email: email || null,
              providerPayment,
            }
          );

          continue;
        }

        if (candidates.length !== 1) {
          summary.ambiguous += 1;

          console.warn(
            "[AUTODEAR][CKASSA][SYNC_NEW_AMBIGUOUS]",
            {
              regPayNum,
              amountKopecks,
              hasEmail: Boolean(email),
              candidates:
                candidates.length,
            }
          );

          continue;
        }

        localPayment =
          candidates[0];
      }

      summary.matched += 1;

      const {
        data: routingPayment,
        error: routingPaymentError,
      } = await supabase
        .from("ckassa_payments")
        .select(
          "purpose,target_id"
        )
        .eq(
          "id",
          localPayment.id
        )
        .single();

      if (
        routingPaymentError ||
        !routingPayment
      ) {
        summary.errors += 1;

        console.error(
          "[AUTODEAR][CKASSA][SYNC_NEW_ROUTING_ERROR]",
          {
            paymentId:
              localPayment.id,
            code:
              routingPaymentError?.code ||
              null,
            message:
              routingPaymentError?.message ||
              "PAYMENT_ROUTING_NOT_FOUND",
          }
        );

        continue;
      }

      const syncCreditRpcName =
        routingPayment.purpose ===
          "vehicle_report_package"
          ? "autodear_credit_vehicle_report_ckassa_payment"
          : "autodear_credit_ckassa_payment";

      console.log(
        "[AUTODEAR][CKASSA][SYNC_NEW_CREDIT_ROUTE]",
        {
          paymentId:
            localPayment.id,
          purpose:
            routingPayment.purpose,
          targetId:
            routingPayment.target_id,
          rpc:
            syncCreditRpcName,
        }
      );

      const {
        data: creditResult,
        error: creditError,
      } = await supabase.rpc(
        syncCreditRpcName,
        {
          p_payment_id:
            localPayment.id,
          p_reg_pay_num:
            regPayNum,
          p_provider_state:
            providerState,
          p_callback_payload:
            providerPayment || {},
        }
      );

      if (creditError) {
        summary.errors += 1;

        console.error(
          "[AUTODEAR][CKASSA][SYNC_NEW_CREDIT_ERROR]",
          {
            paymentId:
              localPayment.id,
            regPayNum,
            code:
              creditError.code,
            message:
              creditError.message,
          }
        );

        continue;
      }

      if (
        creditResult?.duplicate === true
      ) {
        summary.duplicate += 1;
      } else if (
        creditResult?.credited === true
      ) {
        summary.credited += 1;
      } else {
        summary.notPaid += 1;
      }
    }

    console.log(
      "[AUTODEAR][CKASSA][SYNC_NEW_OK]",
      summary
    );

    return res.json({
      ok: true,
      summary,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][CKASSA][SYNC_NEW_ERROR]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        error?.name === "AbortError"
          ? "CKASSA_SYNC_TIMEOUT"
          : error?.message ||
            "CKASSA_SYNC_ERROR",
    });
  }
});



// ============================================================
// AUTODEAR BONUS LEDGER — READ ONLY FOR CLIENT
//
// Bonus points are NOT money and are intentionally separated
// from personal/business wallets.
//
// The authenticated client may read only its own ledger.
// Bonus creation/spending will be performed only by trusted
// AUTODEAR server flows.
// ============================================================

app.get("/api/bonuses/me", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const authUserId =
    String(
      authUser?.id || ""
    ).trim();

  if (!authUserId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabase) {
    return res.status(500).json({
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    });
  }

  try {
    const {
      data: profile,
      error: profileError,
    } = await supabaseReadWithRetry(
      () =>
        supabase
          .from("profiles")
          .select("id,auth_user_id")
          .or(
            `auth_user_id.eq.${authUserId},id.eq.${authUserId}`
          )
          .limit(1)
          .maybeSingle(),
      "bonus-ledger-profile"
    );

    if (profileError) {
      console.error(
        "[AUTODEAR][BONUS_LEDGER][PROFILE_ERROR]",
        {
          authUserId,
          code:
            profileError.code || null,
          message:
            profileError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_PROFILE_LOOKUP_FAILED",
      });
    }

    const profileId =
      String(
        profile?.id || ""
      ).trim();

    if (!profileId) {
      return res.status(404).json({
        ok: false,
        error:
          "BONUS_PROFILE_NOT_FOUND",
      });
    }

    const {
      data,
      error,
    } = await supabaseReadWithRetry(
      () =>
        supabase
          .from("bonuses")
          .select(
            "id,user_id,title,amount,type,expires_at,source_type,source_id,created_at"
          )
          .eq(
            "user_id",
            profileId
          )
          .order(
            "created_at",
            {
              ascending: false,
            }
          ),
      "bonus-ledger-me"
    );

    if (error) {
      console.error(
        "[AUTODEAR][BONUS_LEDGER][READ_ERROR]",
        {
          authUserId,
          profileId,
          code:
            error.code || null,
          message:
            error.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_LEDGER_READ_FAILED",
      });
    }

    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error:
          "BONUS_SERVICE_NOT_CONFIGURED",
      });
    }

    const bonusRows =
      Array.isArray(data)
        ? data
        : [];

    const incomeIds =
      bonusRows
        .filter(
          (row) =>
            String(
              row?.type || ""
            ) === "income"
        )
        .map((row) =>
          String(
            row?.id || ""
          ).trim()
        )
        .filter(Boolean);

    const expenseIds =
      bonusRows
        .filter(
          (row) =>
            String(
              row?.type || ""
            ) === "expense"
        )
        .map((row) =>
          String(
            row?.id || ""
          ).trim()
        )
        .filter(Boolean);

    let allocationRows = [];

    if (
      incomeIds.length > 0 ||
      expenseIds.length > 0
    ) {
      const {
        data: allocations,
        error: allocationsError,
      } =
        await supabaseReadWithRetry(
          () =>
            supabaseServiceRole
              .from(
                "bonus_spend_allocations"
              )
              .select(
                "income_bonus_id,expense_bonus_id,amount"
              )
              .eq(
                "user_id",
                profileId
              ),
          "bonus-ledger-allocations"
        );

      if (allocationsError) {
        console.error(
          "[AUTODEAR][BONUS_LEDGER][ALLOCATIONS_ERROR]",
          {
            authUserId,
            profileId,
            code:
              allocationsError.code ||
              null,
            message:
              allocationsError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BONUS_ALLOCATIONS_READ_FAILED",
        });
      }

      allocationRows =
        Array.isArray(allocations)
          ? allocations
          : [];
    }

    const allocatedByIncome =
      new Map();

    const allocatedExpenseIds =
      new Set();

    const allocatedByExpense =
      new Map();

    for (
      const allocation of
      allocationRows
    ) {
      const incomeBonusId =
        String(
          allocation?.income_bonus_id ||
          ""
        ).trim();

      const expenseBonusId =
        String(
          allocation?.expense_bonus_id ||
          ""
        ).trim();

      const amount =
        Math.max(
          0,
          Number(
            allocation?.amount || 0
          )
        );

      if (
        incomeBonusId &&
        Number.isFinite(amount)
      ) {
        allocatedByIncome.set(
          incomeBonusId,
          Number(
            allocatedByIncome.get(
              incomeBonusId
            ) || 0
          ) + amount
        );
      }

      if (expenseBonusId) {
        allocatedExpenseIds.add(
          expenseBonusId
        );

        allocatedByExpense.set(
          expenseBonusId,
          Number(
            allocatedByExpense.get(
              expenseBonusId
            ) || 0
          ) + amount
        );
      }
    }

    const unallocatedExpenseIds =
      expenseIds.filter(
        (expenseId) =>
          !allocatedExpenseIds.has(
            expenseId
          )
      );

    if (
      unallocatedExpenseIds.length > 0
    ) {
      console.error(
        "[AUTODEAR][BONUS_LEDGER][UNALLOCATED_EXPENSE]",
        {
          authUserId,
          profileId,
          count:
            unallocatedExpenseIds.length,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_LEDGER_REQUIRES_RECONCILIATION",
      });
    }

    const expenseAllocationMismatches =
      bonusRows
        .filter(
          (row) =>
            String(
              row?.type || ""
            ) === "expense"
        )
        .map((row) => {
          const expenseId =
            String(
              row?.id || ""
            ).trim();

          const expenseAmount =
            Math.max(
              0,
              Number(
                row?.amount || 0
              )
            );

          const allocatedAmount =
            Math.max(
              0,
              Number(
                allocatedByExpense.get(
                  expenseId
                ) || 0
              )
            );

          return {
            expenseId,
            expenseAmount,
            allocatedAmount,
          };
        })
        .filter(
          (item) =>
            !item.expenseId ||
            !Number.isFinite(
              item.expenseAmount
            ) ||
            item.expenseAmount <= 0 ||
            !Number.isFinite(
              item.allocatedAmount
            ) ||
            item.allocatedAmount !==
              item.expenseAmount
        );

    if (
      expenseAllocationMismatches.length >
      0
    ) {
      console.error(
        "[AUTODEAR][BONUS_LEDGER][EXPENSE_ALLOCATION_MISMATCH]",
        {
          authUserId,
          profileId,
          count:
            expenseAllocationMismatches.length,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_LEDGER_REQUIRES_RECONCILIATION",
      });
    }

    const now = Date.now();

    const balance =
      bonusRows.reduce(
        (sum, row) => {
          if (
            String(
              row?.type || ""
            ) !== "income"
          ) {
            return sum;
          }

          const amount =
            Math.max(
              0,
              Number(
                row?.amount || 0
              )
            );

          if (
            !Number.isFinite(amount) ||
            amount <= 0
          ) {
            return sum;
          }

          const createdAtMs =
            new Date(
              row?.created_at || ""
            ).getTime();

          const explicitExpiresAtMs =
            new Date(
              row?.expires_at || ""
            ).getTime();

          const expiresAtMs =
            Number.isFinite(
              explicitExpiresAtMs
            )
              ? explicitExpiresAtMs
              : Number.isFinite(
                  createdAtMs
                )
              ? createdAtMs +
                365 *
                  24 *
                  60 *
                  60 *
                  1000
              : 0;

          if (
            !expiresAtMs ||
            expiresAtMs <= now
          ) {
            return sum;
          }

          const bonusId =
            String(
              row?.id || ""
            ).trim();

          const allocated =
            Math.max(
              0,
              Number(
                allocatedByIncome.get(
                  bonusId
                ) || 0
              )
            );

          return (
            sum +
            Math.max(
              0,
              amount - allocated
            )
          );
        },
        0
      );

    const transactions =
      (
        Array.isArray(data)
          ? data
          : []
      ).map((row) => ({
        id: row.id,
        userId: row.user_id,
        title:
          String(
            row.title || ""
          ),
        amount:
          Number(
            row.amount || 0
          ),
        type: row.type,
        expiresAt:
          row.expires_at || null,
        sourceType:
          row.source_type || null,
        sourceId:
          row.source_id || null,
        createdAt:
          row.created_at,
      }));

    return res.json({
      ok: true,
      userId: authUserId,
      profileId,
      balance,
      transactions,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][BONUS_LEDGER][READ_FATAL]",
      {
        authUserId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BONUS_LEDGER_READ_FAILED",
    });
  }
});

// ============================================================
// AUTODEAR COMPLETED DEAL BONUS — TRUSTED SERVER FLOW
//
// Client sends only requestId.
// Deal state, customer, station and repair amount are loaded from business_requests.
// Bonus amount is calculated only on the AUTODEAR server.
// ============================================================

app.post("/api/bonuses/award-completed-deal", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const authUserId =
    String(
      authUser?.id || ""
    ).trim();

  if (!authUserId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  const requestId =
    String(
      req.body?.requestId || ""
    ).trim();

  if (!requestId) {
    return res.status(400).json({
      ok: false,
      error:
        "BONUS_REQUEST_ID_REQUIRED",
    });
  }


  // AUTODEAR_STO_FINALIZATION_V39153

  // New STO requests must only be finalized
  // by the atomic server transaction.

  if (requestId.startsWith("req_sto_")) {
    return res.status(409).json({
      ok: false,
      error: "STO_ATOMIC_FINALIZATION_REQUIRED"
    });
  }

  // END_AUTODEAR_STO_FINALIZATION_V39153

  if (!supabaseServiceRole) {
    console.error(
      "[AUTODEAR][BONUS_AWARD][SERVICE_ROLE_MISSING]"
    );

    return res.status(503).json({
      ok: false,
      error:
        "BONUS_SERVICE_NOT_CONFIGURED",
    });
  }

  try {

    /*
     * business_requests is the canonical source for this award.
     *
     * business_id = owner/business account
     * station_id  = concrete published station card
     *
     */
    const {
      data: businessRequest,
      error: requestError,
    } = await supabaseServiceRole
      .from("business_requests")
      .select(
        "id,business_id,station_id,customer_id,status,repair_amount"
      )
      .eq(
        "id",
        requestId
      )
      .maybeSingle();

    if (requestError) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][REQUEST_ERROR]",
        {
          authUserId,
          requestId,
          code:
            requestError.code || null,
          message:
            requestError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_REQUEST_LOOKUP_FAILED",
      });
    }

    if (!businessRequest) {
      return res.status(404).json({
        ok: false,
        error:
          "BONUS_REQUEST_NOT_FOUND",
      });
    }

    if (
      String(
        businessRequest.status || ""
      ).trim() !== "completed"
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_REQUEST_NOT_COMPLETED",
      });
    }

    const stationId =
      String(
        businessRequest.station_id || ""
      ).trim();

    if (!stationId) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_STATION_ID_REQUIRED",
      });
    }

    const {
      data: station,
      error: stationError,
    } = await supabaseServiceRole
      .from("stations")
      .select("id,owner_id")
      .eq(
        "id",
        stationId
      )
      .maybeSingle();

    if (stationError) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][STATION_ERROR]",
        {
          authUserId,
          requestId,
          stationId,
          code:
            stationError.code || null,
          message:
            stationError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_STATION_LOOKUP_FAILED",
      });
    }

    if (!station) {
      return res.status(404).json({
        ok: false,
        error:
          "BONUS_STATION_NOT_FOUND",
      });
    }

    const stationOwnerId =
      String(
        station.owner_id || ""
      ).trim();

    if (stationOwnerId !== authUserId) {
      console.warn(
        "[AUTODEAR][BONUS_AWARD][BUSINESS_MISMATCH]",
        {
          authUserId,
          requestId,
          stationId,
          stationOwnerId,
        }
      );

      return res.status(403).json({
        ok: false,
        error:
          "BONUS_DEAL_ACCESS_DENIED",
      });
    }

    const customerId =
      String(
        businessRequest.customer_id || ""
      ).trim();

    if (!customerId) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_CUSTOMER_NOT_FOUND",
      });
    }

    const {
      data: customerProfile,
      error: customerProfileError,
    } = await supabaseServiceRole
      .from("profiles")
      .select("id,auth_user_id")
      .or(
        `auth_user_id.eq.${customerId},id.eq.${customerId}`
      )
      .limit(1)
      .maybeSingle();

    if (customerProfileError) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][CUSTOMER_PROFILE_ERROR]",
        {
          requestId,
          customerId,
          code:
            customerProfileError.code ||
            null,
          message:
            customerProfileError.message ||
            null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_CUSTOMER_LOOKUP_FAILED",
      });
    }

    const profileId =
      String(
        customerProfile?.id || ""
      ).trim();

    if (!profileId) {
      return res.status(404).json({
        ok: false,
        error:
          "BONUS_CUSTOMER_PROFILE_NOT_FOUND",
      });
    }

    const repairAmount =
      Number(
        businessRequest.repair_amount
      );

    if (
      !Number.isFinite(repairAmount) ||
      repairAmount <= 0
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_REPAIR_AMOUNT_NOT_AVAILABLE",
      });
    }

    const {
      data: subscription,
      error: subscriptionError,
    } = await supabaseServiceRole
      .from("business_subscriptions")
      .select(
        "business_id,plan,active,expires_at"
      )
      .eq(
        "business_id",
        stationOwnerId
      )
      .maybeSingle();

    if (subscriptionError) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][SUBSCRIPTION_ERROR]",
        {
          requestId,
          stationId,
          stationOwnerId,
          code:
            subscriptionError.code || null,
          message:
            subscriptionError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_SUBSCRIPTION_LOOKUP_FAILED",
      });
    }

    const nowMs = Date.now();
    const expiresAtMs =
      subscription?.expires_at
        ? Date.parse(subscription.expires_at)
        : NaN;

    const subscriptionActive =
      subscription?.active === true &&
      Number.isFinite(expiresAtMs) &&
      expiresAtMs > nowMs;

    const rawPlan =
      subscriptionActive
        ? String(
            subscription?.plan || ""
          ).trim()
        : "";

    const commissionPlan =
      rawPlan === "max"
        ? "max"
        : rawPlan === "pro"
          ? "pro"
          : "partner";

    const {
      data: financeSettings,
      error: financeSettingsError,
    } = await supabaseServiceRole
      .from("business_finance_settings")
      .select("*")
      .eq("id", "global")
      .maybeSingle();

    if (financeSettingsError) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][FINANCE_SETTINGS_ERROR]",
        {
          requestId,
          code:
            financeSettingsError.code || null,
          message:
            financeSettingsError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_FINANCE_SETTINGS_LOOKUP_FAILED",
      });
    }

    if (!financeSettings) {
      return res.status(503).json({
        ok: false,
        error:
          "BONUS_FINANCE_SETTINGS_NOT_CONFIGURED",
      });
    }

    const commissionRange =
      repairAmount <= 20000
        ? "up_to_20000"
        : repairAmount <= 50000
          ? "up_to_50000"
          : "above_50000";

    const commissionColumn =
      `commission_${commissionRange}_${commissionPlan}`;

    const commissionPercent =
      Number(
        financeSettings[
          commissionColumn
        ]
      );

    if (
      !Number.isFinite(commissionPercent) ||
      commissionPercent < 0 ||
      commissionPercent > 100
    ) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][INVALID_COMMISSION]",
        {
          requestId,
          commissionColumn,
          commissionPercent,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_COMMISSION_INVALID",
      });
    }

    const platformRevenue =
      Math.round(
        repairAmount *
          commissionPercent /
          100
      );

    if (platformRevenue <= 0) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_PLATFORM_REVENUE_NOT_AVAILABLE",
      });
    }

    const bonusAmount =
      calculateAutodearDealBonus(
        platformRevenue
      );

    if (
      !Number.isInteger(bonusAmount) ||
      bonusAmount <= 0
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_AWARD_NOT_AVAILABLE",
      });
    }

    const sourceType =
      "business_request";

    /*
     * Idempotency is enforced by the bonus ledger unique source
     * index. First return an existing award when this request was
     * already processed.
     */
    const {
      data: existingBonus,
      error: existingError,
    } = await supabaseServiceRole
      .from("bonuses")
      .select(
        "id,user_id,title,amount,type,expires_at,source_type,source_id,created_at"
      )
      .eq(
        "user_id",
        profileId
      )
      .eq(
        "source_type",
        sourceType
      )
      .eq(
        "source_id",
        requestId
      )
      .eq(
        "type",
        "income"
      )
      .maybeSingle();

    if (existingError) {
      console.error(
        "[AUTODEAR][BONUS_AWARD][EXISTING_ERROR]",
        {
          requestId,
          profileId,
          code:
            existingError.code || null,
          message:
            existingError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_AWARD_LOOKUP_FAILED",
      });
    }

    if (existingBonus) {
      return res.json({
        ok: true,
        duplicate: true,
        requestId,
        bonus:
          existingBonus,
      });
    }

    const createdAt =
      new Date();

    const expiresAt =
      new Date(
        createdAt.getTime() +
          AUTODEAR_BONUS_ECONOMICS
            .lifetimeDays *
            24 *
            60 *
            60 *
            1000
      );

    const bonusRow = {
      id:
        `bonus_deal_${requestId}`,
      user_id:
        profileId,
      title:
        "Бонусы за визит",
      amount:
        bonusAmount,
      type:
        "income",
      expires_at:
        expiresAt.toISOString(),
      source_type:
        sourceType,
      source_id:
        requestId,
      created_at:
        createdAt.toISOString(),
    };

    const {
      data: insertedBonus,
      error: insertError,
    } = await supabaseServiceRole
      .from("bonuses")
      .insert(
        bonusRow
      )
      .select(
        "id,user_id,title,amount,type,expires_at,source_type,source_id,created_at"
      )
      .single();

    if (insertError) {
      /*
       * A concurrent retry may win the unique source race.
       * Re-read the canonical row instead of creating another award.
       */
      if (
        String(
          insertError.code || ""
        ) === "23505"
      ) {
        const {
          data: duplicateBonus,
          error: duplicateError,
        } = await supabaseServiceRole
          .from("bonuses")
          .select(
            "id,user_id,title,amount,type,expires_at,source_type,source_id,created_at"
          )
          .eq(
            "user_id",
            profileId
          )
          .eq(
            "source_type",
            sourceType
          )
          .eq(
            "source_id",
            requestId
          )
          .eq(
            "type",
            "income"
          )
          .maybeSingle();

        if (
          !duplicateError &&
          duplicateBonus
        ) {
          return res.json({
            ok: true,
            duplicate: true,
            requestId,
            bonus:
              duplicateBonus,
          });
        }
      }

      console.error(
        "[AUTODEAR][BONUS_AWARD][INSERT_ERROR]",
        {
          requestId,
          profileId,
          code:
            insertError.code || null,
          message:
            insertError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_AWARD_INSERT_FAILED",
      });
    }

    console.log(
      "[AUTODEAR][BONUS_AWARD][OK]",
      {
        authUserId,
        profileId,
        requestId,
        platformRevenue,
        bonusAmount,
      }
    );

    /*
     * Бонус к этому моменту уже записан.
     * Уведомление и push — вторичные каналы доставки:
     * их ошибка не должна отменять начисление.
     */
    try {
      const bonusTitle = "Бонусы начислены";
      const bonusBody =
        `Вам начислено ${bonusAmount} бонусов AUTODEAR.`;

      const bonusRelatedId =
        String(
          insertedBonus?.id || ""
        ).trim();

      const bonusPushData = {
        recipient_role:
          "user",

        type: "bonus_earned",
        eventType: "bonus_earned",
        category: "bonus",
        bonusId:
          bonusRelatedId || null,
        requestId,
        amount: bonusAmount,
        route: "/profile/bonuses",
      };

      const {
        error: bonusNotificationError,
      } = await supabaseServiceRole
        .from("notifications")
        .insert({
          recipient_role: "user",
          recipient_id: customerId,
          title: bonusTitle,
          body: bonusBody,
          type: "bonus",
          related_type: "bonus_earned",
          related_id:
            bonusRelatedId || requestId,
          is_read: false,
        });

      if (bonusNotificationError) {
        console.warn(
          "[AUTODEAR][BONUS_AWARD][NOTIFICATION_ERROR]",
          {
            requestId,
            customerId,
            code:
              bonusNotificationError.code || null,
            message:
              bonusNotificationError.message || null,
          }
        );
      }

      try {
        const {
          data: bonusTokenRows,
          error: bonusTokensError,
        } = await supabaseServiceRole
          .from("device_push_tokens")
          .select("expo_push_token")
          .eq("user_id", customerId)
          .eq("is_active", true);

        if (bonusTokensError) {
          throw bonusTokensError;
        }

        const bonusTokens =
          (Array.isArray(bonusTokenRows)
            ? bonusTokenRows
            : [])
            .map((row) =>
              String(
                row?.expo_push_token || ""
              ).trim()
            )
            .filter(Boolean);

        if (bonusTokens.length) {
          await sendAutodearExpoPush({
            tokens: bonusTokens,
            title: bonusTitle,
            body: bonusBody,
            data: bonusPushData,
          });
        }
      } catch (pushError) {
        console.warn(
          "[AUTODEAR][BONUS_AWARD][PUSH_ERROR]",
          {
            requestId,
            customerId,
            message:
              pushError?.message ||
              String(pushError),
          }
        );
      }
    } catch (notificationError) {
      console.warn(
        "[AUTODEAR][BONUS_AWARD][NOTIFICATION_ERROR]",
        {
          requestId,
          customerId,
          message:
            notificationError?.message ||
            String(notificationError),
        }
      );
    }

    return res.json({
      ok: true,
      duplicate: false,
      requestId,
      platformRevenue,
      bonusAmount,
      bonus:
        insertedBonus,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][BONUS_AWARD][FATAL]",
      {
        authUserId,
        requestId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BONUS_AWARD_FAILED",
    });
  }
});


// ============================================================
// AUTODEAR BONUS REDEMPTION — TRUSTED SERVER FLOW
//
// Client sends only:
//   requestId
//   requestedBonus
//
// Financial context is NEVER trusted from the client.
// Customer, station, completion status and repair amount are
// loaded from business_requests by the server.
//
// The actual ledger expense is created only by the
// service-role-only PostgreSQL RPC.
// ============================================================

app.post("/api/bonuses/redeem", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUser =
    authResult?.user || null;

  const authUserId =
    String(
      authUser?.id || ""
    ).trim();

  if (!authUserId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  const requestId =
    String(
      req.body?.requestId || ""
    ).trim();

  const requestedBonus =
    Number(
      req.body?.requestedBonus
    );

  if (!requestId) {
    return res.status(400).json({
      ok: false,
      error:
        "BONUS_REQUEST_ID_REQUIRED",
    });
  }

  if (
    !Number.isInteger(requestedBonus) ||
    requestedBonus <= 0
  ) {
    return res.status(400).json({
      ok: false,
      error:
        "BONUS_AMOUNT_INVALID",
    });
  }

  /*
   * Fail closed.
   *
   * The ordinary `supabase` client may intentionally support
   * an anon fallback elsewhere in the server. Financial bonus
   * spending must NEVER use that fallback.
   */
  if (!supabaseServiceRole) {
    console.error(
      "[AUTODEAR][BONUS_REDEEM][SERVICE_ROLE_MISSING]"
    );

    return res.status(503).json({
      ok: false,
      error:
        "BONUS_SERVICE_NOT_CONFIGURED",
    });
  }

  try {
    /*
     * Resolve auth UUID -> canonical AUTODEAR profile UUID.
     * Legacy profiles are supported by checking both columns.
     */
    const {
      data: profile,
      error: profileError,
    } = await supabaseServiceRole
      .from("profiles")
      .select("id,auth_user_id")
      .or(
        `auth_user_id.eq.${authUserId},id.eq.${authUserId}`
      )
      .limit(1)
      .maybeSingle();

    if (profileError) {
      console.error(
        "[AUTODEAR][BONUS_REDEEM][PROFILE_ERROR]",
        {
          authUserId,
          code:
            profileError.code || null,
          message:
            profileError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_PROFILE_LOOKUP_FAILED",
      });
    }

    const profileId =
      String(
        profile?.id || ""
      ).trim();

    if (!profileId) {
      return res.status(404).json({
        ok: false,
        error:
          "BONUS_PROFILE_NOT_FOUND",
      });
    }

    /*
     * SECURITY:
     * Request ID comes from the client, but all financial
     * properties are loaded from the database.
     */
    const {
      data: businessRequest,
      error: requestError,
    } = await supabaseServiceRole
      .from("business_requests")
      .select(
        "id,customer_id,business_id,station_id,status,repair_amount"
      )
      .eq(
        "id",
        requestId
      )
      .maybeSingle();

    if (requestError) {
      console.error(
        "[AUTODEAR][BONUS_REDEEM][REQUEST_ERROR]",
        {
          authUserId,
          profileId,
          requestId,
          code:
            requestError.code || null,
          message:
            requestError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_REQUEST_LOOKUP_FAILED",
      });
    }

    if (!businessRequest) {
      return res.status(404).json({
        ok: false,
        error:
          "BONUS_REQUEST_NOT_FOUND",
      });
    }

    const requestCustomerId =
      String(
        businessRequest.customer_id ||
        ""
      ).trim();

    /*
     * New AUTODEAR accounts normally have profile.id equal to
     * auth user UUID. Keep authUserId compatibility for legacy
     * request rows while canonical profileId remains the ledger
     * identity passed to PostgreSQL.
     */
    if (
      !requestCustomerId ||
      (
        requestCustomerId !== profileId &&
        requestCustomerId !== authUserId
      )
    ) {
      console.warn(
        "[AUTODEAR][BONUS_REDEEM][CUSTOMER_MISMATCH]",
        {
          authUserId,
          profileId,
          requestId,
        }
      );

      return res.status(403).json({
        ok: false,
        error:
          "BONUS_REQUEST_ACCESS_DENIED",
      });
    }

    if (
      String(
        businessRequest.status ||
        ""
      ).trim() !== "completed"
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_REQUEST_NOT_COMPLETED",
      });
    }

    const stationId =
      String(
        businessRequest.station_id ||
        businessRequest.business_id ||
        ""
      ).trim();

    if (!stationId) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_STATION_NOT_FOUND",
      });
    }

    const serviceAmount =
      Number(
        businessRequest.repair_amount
      );

    if (
      !Number.isFinite(serviceAmount) ||
      serviceAmount <= 0
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "BONUS_SERVICE_AMOUNT_NOT_AVAILABLE",
      });
    }

    /*
     * The RPC performs:
     * - active partner validation
     * - payment percentage limit
     * - current non-expired balance calculation
     * - idempotency
     * - customer-level concurrency lock
     * - immutable expense creation
     * - FEFO/FIFO allocation
     */
    const {
      data: redeemResult,
      error: redeemError,
    } = await supabaseServiceRole.rpc(
      "autodear_redeem_partner_bonus",
      {
        p_customer_id:
          profileId,

        p_station_id:
          stationId,

        p_source_type:
          "business_request",

        p_source_id:
          requestId,

        p_service_amount:
          serviceAmount,

        p_requested_bonus:
          requestedBonus,
      }
    );

    if (redeemError) {
      console.error(
        "[AUTODEAR][BONUS_REDEEM][RPC_ERROR]",
        {
          authUserId,
          profileId,
          requestId,
          stationId,
          code:
            redeemError.code || null,
          message:
            redeemError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "BONUS_REDEEM_FAILED",
      });
    }

    if (
      !redeemResult ||
      redeemResult.ok !== true
    ) {
      const rpcError =
        String(
          redeemResult?.error ||
          "BONUS_REDEEM_REJECTED"
        );

      const status =
        rpcError ===
          "BONUS_PARTNER_NOT_ACTIVE"
          ? 409
          : rpcError ===
              "BONUS_AMOUNT_EXCEEDS_LIMIT"
            ? 409
            : rpcError ===
                "BONUS_NOT_AVAILABLE"
              ? 409
              : 400;

      return res.status(status).json({
        ...(redeemResult || {}),
        ok: false,
      });
    }

    console.log(
      "[AUTODEAR][BONUS_REDEEM][OK]",
      {
        authUserId,
        profileId,
        requestId,
        stationId,
        approvedBonus:
          redeemResult.approvedBonus ||
          0,
        duplicate:
          redeemResult.duplicate ===
          true,
      }
    );

    return res.json({
      ok: true,
      requestId,
      stationId,
      result:
        redeemResult,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][BONUS_REDEEM][FATAL]",
      {
        authUserId,
        requestId,
        message:
          error?.message ||
          String(error),
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BONUS_REDEEM_FAILED",
    });
  }
});


// ============================================================
// AUTODEAR LISTINGS — SERVER PRICE REDUCTION
//
// Источник истины: Supabase.
//
// Клиент передаёт только:
// - listingId в URL;
// - новую цену;
// - operationKey.
//
// Сервер сам:
// - проверяет auth;
// - проверяет владельца;
// - проверяет, что цена действительно уменьшена;
// - считает процент;
// - сохраняет историю;
// - после успешной записи запускает уведомления
//   пользователям, у которых объявление в избранном.
// ============================================================

function formatAutodearListingPrice(value) {
  return `${new Intl.NumberFormat(
    "ru-RU"
  ).format(
    Math.max(
      0,
      Math.round(
        Number(value) || 0
      )
    )
  )} ₽`;
}


async function sendAutodearListingPriceFcmPush({
  tokens,
  title,
  body,
  data,
}) {
  const cleanTokens =
    Array.from(
      new Set(
        (
          Array.isArray(tokens)
            ? tokens
            : []
        )
          .map(
            (item) =>
              String(
                item || ""
              ).trim()
          )
          .filter(Boolean)
      )
    );

  if (!cleanTokens.length) {
    return {
      ok: true,
      sent: 0,
      reason:
        "NO_PUSH_TOKENS",
    };
  }

  /*
   * device_push_tokens.expo_push_token —
   * историческое имя колонки.
   * Сейчас внутри хранится настоящий FCM token.
   */
  const functionBaseUrl =
    String(
      process.env.SUPABASE_URL ||
      process.env
        .EXPO_PUBLIC_SUPABASE_URL ||
      ""
    )
      .trim()
      .replace(
        /\/+$/,
        ""
      );

  const functionKey =
    String(
      process.env.SUPABASE_ANON_KEY ||
      process.env
        .EXPO_PUBLIC_SUPABASE_ANON_KEY ||
      process.env
        .SUPABASE_SERVICE_ROLE_KEY ||
      ""
    ).trim();

  if (!functionBaseUrl) {
    throw new Error(
      "LISTING_PRICE_FCM_SUPABASE_URL_MISSING"
    );
  }

  if (!functionKey) {
    throw new Error(
      "LISTING_PRICE_FCM_SUPABASE_KEY_MISSING"
    );
  }

  const response =
    await fetch(
      `${functionBaseUrl}/functions/v1/send-fcm-push`,
      {
        method:
          "POST",

        headers: {
          "Content-Type":
            "application/json",

          apikey:
            functionKey,

          Authorization:
            `Bearer ${functionKey}`,
        },

        body:
          JSON.stringify({
            title:
              String(
                title || ""
              ),

            body:
              String(
                body || ""
              ),

            type:
              data?.type ||
              data?.eventType ||
              "listing_price_reduced",

            data:
              data || {},

            tokens:
              cleanTokens,
          }),
      }
    );

  const responseText =
    await response.text();

  let payload = null;

  try {
    payload =
      JSON.parse(
        responseText
      );
  } catch {
    payload = {
      raw:
        responseText,
    };
  }

  if (
    !response.ok ||
    payload?.ok !== true
  ) {
    throw new Error(
      `LISTING_PRICE_FCM_FAILED_${response.status}: ${
        payload?.reason ||
        responseText
      }`
    );
  }

  return {
    ok: true,

    sent:
      Number(
        payload?.sent || 0
      ),

    total:
      cleanTokens.length,

    payload,
  };
}


async function notifyAutodearListingPriceReduced({
  listingId,
  ownerId,
  title,
  previousPrice,
  nextPrice,
  priceDropAmount,
  priceChangePercent,
  operationKey,
}) {
  if (!supabaseServiceRole) {
    throw new Error(
      "LISTING_PRICE_REDUCTION_SERVICE_ROLE_MISSING"
    );
  }

  const {
    data: favoriteRows,
    error: favoritesError,
  } =
    await supabaseServiceRole
      .from("favorites")
      .select("user_id")
      .eq(
        "target_type",
        "listing"
      )
      .eq(
        "target_id",
        listingId
      )
      .eq(
        "status",
        "active"
      );

  if (favoritesError) {
    throw favoritesError;
  }

  const recipientIds =
    Array.from(
      new Set(
        (
          Array.isArray(
            favoriteRows
          )
            ? favoriteRows
            : []
        )
          .map(
            (row) =>
              String(
                row?.user_id ||
                ""
              ).trim()
          )
          .filter(
            (userId) =>
              Boolean(userId) &&
              userId !==
                String(
                  ownerId ||
                  ""
                ).trim()
          )
      )
    );

  if (!recipientIds.length) {
    console.log(
      "[AUTODEAR][LISTING_PRICE_REDUCTION][NO_RECIPIENTS]",
      {
        listingId,
        operationKey,
      }
    );

    return {
      recipients: 0,
      pushSent: 0,
    };
  }

  const notificationTitle =
    `Цена снижена на ${priceChangePercent}%`;

  const notificationBody =
    `«${
      String(
        title ||
        "Объявление AUTODEAR"
      ).trim()
    }»: ` +
    `${formatAutodearListingPrice(
      previousPrice
    )} → ` +
    `${formatAutodearListingPrice(
      nextPrice
    )}. ` +
    `Экономия ${formatAutodearListingPrice(
      priceDropAmount
    )}.`;

  /*
   * Внутренние уведомления создаём независимо
   * от наличия FCM-токена.
   */
  const notificationRows =
    recipientIds.map(
      (recipientId) => ({
        recipient_role:
          "user",

        recipient_id:
          recipientId,

        title:
          notificationTitle,

        body:
          notificationBody,

        type:
          "listing_price_reduced",

        related_type:
          "listing",

        related_id:
          listingId,

        is_read:
          false,
      })
    );

  const {
    error: notificationError,
  } =
    await supabaseServiceRole
      .from("notifications")
      .insert(
        notificationRows
      );

  if (notificationError) {
    console.error(
      "[AUTODEAR][LISTING_PRICE_REDUCTION][NOTIFICATION_INSERT_ERROR]",
      {
        listingId,
        operationKey,
        code:
          notificationError.code ||
          null,
        message:
          notificationError.message ||
          null,
      }
    );

    /*
     * Push всё равно пробуем отправить.
     * Изменение цены уже состоялось.
     */
  }

  const {
    data: tokenRows,
    error: tokensError,
  } =
    await supabaseServiceRole
      .from(
        "device_push_tokens"
      )
      .select(
        "user_id,expo_push_token"
      )
      .in(
        "user_id",
        recipientIds
      )
      .eq(
        "is_active",
        true
      );

  if (tokensError) {
    throw tokensError;
  }

  const tokens =
    Array.from(
      new Set(
        (
          Array.isArray(
            tokenRows
          )
            ? tokenRows
            : []
        )
          .map(
            (row) =>
              String(
                row?.expo_push_token ||
                ""
              ).trim()
          )
          .filter(Boolean)
      )
    );

  let pushSent = 0;

  if (tokens.length) {
    const pushResult =
      await sendAutodearListingPriceFcmPush({
        tokens,

        title:
          notificationTitle,

        body:
          notificationBody,

        data: {
          recipient_role:
            "user",

          type:
            "listing_price_reduced",

          eventType:
            "listing_price_reduced",

          category:
            "listing",

          listingId,

          relatedType:
            "listing",

          relatedId:
            listingId,

          route:
            `/listing/${encodeURIComponent(
              listingId
            )}`,
        },
      });

    pushSent =
      Number(
        pushResult?.sent || 0
      );
  }

  console.log(
    "[AUTODEAR][LISTING_PRICE_REDUCTION][NOTIFIED]",
    {
      listingId,
      operationKey,
      recipients:
        recipientIds.length,
      tokens:
        tokens.length,
      pushSent,
    }
  );

  return {
    recipients:
      recipientIds.length,
    pushSent,
  };
}


app.post(
  "/api/listings/:listingId/reduce-price",
  async (req, res) => {
    const startedAt =
      Date.now();

    const authResult =
      await resolveAuthenticatedUser(
        req
      );

    const authUserId =
      String(
        authResult?.user?.id ||
        ""
      ).trim();

    if (!authUserId) {
      return res.status(401).json({
        ok: false,
        error:
          authResult?.error ||
          "AUTH_REQUIRED",
      });
    }

    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error:
          "LISTING_PRICE_REDUCTION_SERVICE_NOT_CONFIGURED",
      });
    }

    const listingId =
      String(
        req.params?.listingId ||
        ""
      ).trim();

    const nextPrice =
      Number(
        req.body?.nextPrice
      );

    const operationKey =
      String(
        req.body?.operationKey ||
        ""
      ).trim();

    if (!listingId) {
      return res.status(400).json({
        ok: false,
        error:
          "LISTING_ID_REQUIRED",
      });
    }

    if (
      !Number.isFinite(
        nextPrice
      ) ||
      nextPrice <= 0 ||
      !Number.isInteger(
        nextPrice
      )
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "INVALID_NEXT_PRICE",
      });
    }

    if (
      !operationKey ||
      operationKey.length > 220
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "INVALID_OPERATION_KEY",
      });
    }

    try {
      const {
        data: listing,
        error: listingError,
      } =
        await supabaseServiceRole
          .from("listings")
          .select(
            [
              "id",
              "owner_id",
              "title",
              "price",
              "status",
              "extra_fields",
              "payload",
              "updated_at",
            ].join(",")
          )
          .eq(
            "id",
            listingId
          )
          .maybeSingle();

      if (listingError) {
        throw listingError;
      }

      if (!listing) {
        return res.status(404).json({
          ok: false,
          error:
            "LISTING_NOT_FOUND",
        });
      }

      const ownerId =
        String(
          listing?.owner_id ||
          listing?.payload
            ?.ownerId ||
          ""
        ).trim();

      if (
        !ownerId ||
        ownerId !==
          authUserId
      ) {
        console.warn(
          "[AUTODEAR][LISTING_PRICE_REDUCTION][OWNER_MISMATCH]",
          {
            listingId,
            authUserId,
            ownerId,
          }
        );

        return res.status(403).json({
          ok: false,
          error:
            "LISTING_OWNER_FORBIDDEN",
        });
      }

      if (
        String(
          listing?.status ||
          ""
        ).toLowerCase() !==
        "active"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "LISTING_NOT_ACTIVE",
        });
      }

      const previousPrice =
        Math.round(
          Number(
            listing?.price ||
            listing?.payload
              ?.price ||
            0
          )
        );

      if (
        !Number.isFinite(
          previousPrice
        ) ||
        previousPrice <= 0
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "LISTING_CURRENT_PRICE_INVALID",
        });
      }

      const payload =
        listing?.payload &&
        typeof listing.payload ===
          "object"
          ? listing.payload
          : {};

      const rowExtraFields =
        listing?.extra_fields &&
        typeof listing
          .extra_fields ===
          "object"
          ? listing.extra_fields
          : {};

      const payloadExtraFields =
        payload?.extraFields &&
        typeof payload
          .extraFields ===
          "object"
          ? payload.extraFields
          : {};

      const currentExtraFields = {
        ...rowExtraFields,
        ...payloadExtraFields,
      };

      const currentTracking =
        currentExtraFields
          ?.priceTracking &&
        typeof currentExtraFields
          .priceTracking ===
          "object"
          ? currentExtraFields
              .priceTracking
          : {};

      /*
       * Проверяем, работает ли уже автоснижение.
       *
       * Ручное дополнительное снижение больше
       * не должно автоматически отменять план.
       */
      const {
        data: activePricePlan,
        error: activePricePlanError,
      } =
        await supabaseServiceRole
          .from(
            "listing_price_reduction_plans"
          )
          .select("*")
          .eq(
            "listing_id",
            listingId
          )
          .eq(
            "owner_id",
            authUserId
          )
          .eq(
            "status",
            "active"
          )
          .maybeSingle();

      if (activePricePlanError) {
        throw activePricePlanError;
      }

      /*
       * Безопасный повтор того же запроса:
       * цену второй раз не меняем и push
       * второй раз не запускаем.
       */
      if (
        String(
          currentTracking
            ?.lastOperationKey ||
          ""
        ) === operationKey &&
        previousPrice ===
          nextPrice
      ) {
        return res.json({
          ok: true,
          duplicate: true,
          listingId,
          previousPrice:
            Number(
              currentTracking
                ?.previousPrice ||
              previousPrice
            ),
          price:
            nextPrice,
          priceChangePercent:
            Number(
              currentTracking
                ?.priceChangePercent ||
              0
            ),

          cumulativeDropPercent:
            Number(
              currentTracking
                ?.cumulativeDropPercent ||
              currentTracking
                ?.priceChangePercent ||
              0
            ),

          reductionBasePrice:
            Number(
              currentTracking
                ?.reductionBasePrice ||
              currentTracking
                ?.gradualPlan
                ?.startPrice ||
              previousPrice
            ),

          priceDropAmount:
            Math.abs(
              Number(
                currentTracking
                  ?.priceChangeAmount ||
                0
              )
            ),
        });
      }

      if (
        nextPrice >=
        previousPrice
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "PRICE_MUST_BE_LOWER",
          currentPrice:
            previousPrice,
        });
      }

      const priceChangeAmount =
        nextPrice -
        previousPrice;

      const priceDropAmount =
        previousPrice -
        nextPrice;

      const priceChangePercent =
        Math.max(
          1,
          Math.round(
            (
              priceDropAmount /
              previousPrice
            ) *
              100
          )
        );

      const trackingPlanId =
        String(
          currentTracking
            ?.gradualPlan
            ?.id ||
          ""
        ).trim();

      const activePlanId =
        String(
          activePricePlan
            ?.id ||
          ""
        ).trim();

      const badgeCycleActive =
        Boolean(
          currentTracking
            ?.badgeVisibleUntil &&
          Number.isFinite(
            Date.parse(
              String(
                currentTracking
                  .badgeVisibleUntil
              )
            )
          ) &&
          Date.parse(
            String(
              currentTracking
                .badgeVisibleUntil
            )
          ) >
            Date.now()
        );

      const existingCycleBase =
        Math.round(
          Number(
            currentTracking
              ?.reductionBasePrice ||
            0
          )
        );

      const gradualHumanStartPrice =
        Math.round(
          Number(
            trackingPlanId &&
            trackingPlanId ===
              activePlanId
              ? currentTracking
                  ?.gradualPlan
                  ?.startPrice
              : activePricePlan
                  ?.start_price ||
                0
          )
        );

      const reductionBasePrice =
        activePricePlan &&
        gradualHumanStartPrice > 0
          ? gradualHumanStartPrice
          : badgeCycleActive &&
            existingCycleBase > 0
            ? existingCycleBase
            : previousPrice;

      const cumulativeDropPercent =
        Math.max(
          1,
          Math.round(
            (
              (
                reductionBasePrice -
                nextPrice
              ) /
              reductionBasePrice
            ) *
              100
          )
        );

      const changedAt =
        new Date()
          .toISOString();

      const badgeVisibleUntil =
        new Date(
          Date.now() +
            7 *
              24 *
              60 *
              60 *
              1000
        ).toISOString();

      const currentHistory =
        Array.isArray(
          currentTracking
            ?.history
        )
          ? currentTracking
              .history
          : [];

      const historyEntry = {
        from:
          previousPrice,
        to:
          nextPrice,
        amount:
          priceChangeAmount,
        percent:
          priceChangePercent,
        direction:
          "down",
        changedAt,
        operationKey,
      };

      const nextGradualPlanTracking =
        activePricePlan
          ? {
              ...(
                currentTracking
                  ?.gradualPlan &&
                typeof currentTracking
                  .gradualPlan ===
                  "object"
                  ? currentTracking
                      .gradualPlan
                  : {}
              ),

              id:
                activePlanId,

              active:
                nextPrice >
                Number(
                  activePricePlan
                    ?.target_price ||
                  0
                ),

              startPrice:
                reductionBasePrice,

              targetPrice:
                Number(
                  activePricePlan
                    ?.target_price ||
                  0
                ),

              durationDays:
                Number(
                  activePricePlan
                    ?.duration_days ||
                  0
                ),

              completedSteps:
                Number(
                  activePricePlan
                    ?.completed_steps ||
                  0
                ),

              totalSteps:
                Number(
                  activePricePlan
                    ?.total_steps ||
                  0
                ),

              startedAt:
                activePricePlan
                  ?.started_at ||
                null,

              nextRunAt:
                nextPrice >
                Number(
                  activePricePlan
                    ?.target_price ||
                  0
                )
                  ? activePricePlan
                      ?.next_run_at ||
                    null
                  : null,
            }
          : currentTracking
              ?.gradualPlan ||
            null;

      const nextTracking = {
        ...currentTracking,

        previousPrice,
        currentPrice:
          nextPrice,

        priceChangeAmount,
        priceChangePercent,

        reductionBasePrice,
        cumulativeDropPercent,

        ...(nextGradualPlanTracking
          ? {
              gradualPlan:
                nextGradualPlanTracking,
            }
          : {}),

        direction:
          "down",

        changedAt,
        badgeVisibleUntil,

        lastOperationKey:
          operationKey,

        history: [
          historyEntry,
          ...currentHistory,
        ].slice(
          0,
          20
        ),
      };

      const nextExtraFields = {
        ...currentExtraFields,

        priceTracking:
          nextTracking,
      };

      const nextPayload = {
        ...payload,

        price:
          String(
            nextPrice
          ),

        extraFields:
          nextExtraFields,
      };

      /*
       * Оптимистическая защита:
       * если между SELECT и UPDATE другой запрос
       * уже изменил цену, этот запрос ничего
       * не перезаписывает.
       */
      const {
        data: updatedListing,
        error: updateError,
      } =
        await supabaseServiceRole
          .from("listings")
          .update({
            price:
              nextPrice,

            extra_fields:
              nextExtraFields,

            payload:
              nextPayload,

            updated_at:
              changedAt,
          })
          .eq(
            "id",
            listingId
          )
          .eq(
            "owner_id",
            authUserId
          )
          .eq(
            "price",
            previousPrice
          )
          .select(
            "id,owner_id,title,price,status,extra_fields,payload,updated_at"
          )
          .maybeSingle();

      if (updateError) {
        throw updateError;
      }

      if (!updatedListing) {
        return res.status(409).json({
          ok: false,
          error:
            "LISTING_PRICE_CONFLICT",
        });
      }

      console.log(
        "[AUTODEAR][LISTING_PRICE_REDUCTION][SAVED]",
        {
          listingId,
          ownerId:
            authUserId,
          operationKey,
          previousPrice,
          nextPrice,
          priceChangePercent,
          ms:
            Date.now() -
            startedAt,
        }
      );

      /*
       * Ручное дополнительное снижение не отменяет
       * уже работающий gradual-план.
       *
       * Если ручная цена дошла до цели — план
       * считается завершённым.
       *
       * Если цель ещё впереди — математически
       * перебазируем start_price плана, сохраняя
       * target_price, completed_steps и расписание.
       */
      let pricePlanStillActive =
        false;

      if (activePricePlan) {
        const planId =
          String(
            activePricePlan
              ?.id ||
            ""
          ).trim();

        const planTargetPrice =
          Math.round(
            Number(
              activePricePlan
                ?.target_price ||
              0
            )
          );

        const planCompletedSteps =
          Math.max(
            0,
            Math.round(
              Number(
                activePricePlan
                  ?.completed_steps ||
                0
              )
            )
          );

        const planTotalSteps =
          Math.max(
            1,
            Math.round(
              Number(
                activePricePlan
                  ?.total_steps ||
                activePricePlan
                  ?.duration_days ||
                1
              )
            )
          );

        if (
          planId &&
          planTargetPrice > 0 &&
          nextPrice <=
            planTargetPrice
        ) {
          const {
            error: completePlanError,
          } =
            await supabaseServiceRole
              .from(
                "listing_price_reduction_plans"
              )
              .update({
                completed_steps:
                  planTotalSteps,

                status:
                  "completed",

                last_run_at:
                  changedAt,

                next_run_at:
                  null,

                completed_at:
                  changedAt,

                updated_at:
                  changedAt,

                last_error:
                  null,
              })
              .eq(
                "id",
                planId
              )
              .eq(
                "status",
                "active"
              )
              .eq(
                "completed_steps",
                planCompletedSteps
              );

          if (completePlanError) {
            throw completePlanError;
          }

          pricePlanStillActive =
            false;
        } else if (
          planId &&
          planTargetPrice > 0 &&
          planCompletedSteps <
            planTotalSteps
        ) {
          const remainingSteps =
            planTotalSteps -
            planCompletedSteps;

          let rebasedStartPrice =
            planCompletedSteps <= 0
              ? nextPrice
              : Math.round(
                  (
                    nextPrice *
                      planTotalSteps -
                    planTargetPrice *
                      planCompletedSteps
                  ) /
                  remainingSteps
                );

          /*
           * Основная формула округляет цену.
           * Подбираем ближайший start_price,
           * который даёт текущую ручную цену
           * точно на completed_steps.
           */
          if (
            planCompletedSteps > 0
          ) {
            let exactCandidate =
              null;

            for (
              let delta = -20;
              delta <= 20;
              delta += 1
            ) {
              const candidate =
                rebasedStartPrice +
                delta;

              if (
                candidate <=
                planTargetPrice
              ) {
                continue;
              }

              const candidatePrice =
                getAutodearListingPricePlanPrice(
                  {
                    ...activePricePlan,

                    start_price:
                      candidate,
                  },
                  planCompletedSteps
                );

              if (
                candidatePrice ===
                nextPrice
              ) {
                exactCandidate =
                  candidate;

                break;
              }
            }

            if (
              exactCandidate !==
              null
            ) {
              rebasedStartPrice =
                exactCandidate;
            } else {
              throw new Error(
                "PRICE_PLAN_REBASE_ROUNDING_FAILED"
              );
            }
          }

          const {
            data: rebasedPlan,
            error: rebasePlanError,
          } =
            await supabaseServiceRole
              .from(
                "listing_price_reduction_plans"
              )
              .update({
                start_price:
                  rebasedStartPrice,

                updated_at:
                  changedAt,

                last_error:
                  null,
              })
              .eq(
                "id",
                planId
              )
              .eq(
                "status",
                "active"
              )
              .eq(
                "completed_steps",
                planCompletedSteps
              )
              .select(
                "id,status,start_price,target_price,completed_steps,total_steps,next_run_at"
              )
              .maybeSingle();

          if (rebasePlanError) {
            throw rebasePlanError;
          }

          if (!rebasedPlan) {
            throw new Error(
              "PRICE_PLAN_REBASE_CONFLICT"
            );
          }

          pricePlanStillActive =
            true;

          console.log(
            "[AUTODEAR][LISTING_PRICE_PLAN][REBASED_AFTER_MANUAL]",
            {
              planId,
              listingId,
              previousPrice,
              nextPrice,
              humanStartPrice:
                reductionBasePrice,
              internalStartPrice:
                rebasedStartPrice,
              targetPrice:
                planTargetPrice,
              completedSteps:
                planCompletedSteps,
              totalSteps:
                planTotalSteps,
              nextRunAt:
                rebasedPlan
                  ?.next_run_at ||
                null,
            }
          );
        }
      }


      /*
       * Цена УЖЕ подтверждена сервером.
       *
       * Push и внутренние уведомления не должны
       * держать продавца на кнопке «Подождите».
       * Рассылка идёт после подтверждённой записи.
       */
      void notifyAutodearListingPriceReduced({
        listingId,

        ownerId:
          authUserId,

        title:
          updatedListing?.title ||
          listing?.title ||
          "Объявление AUTODEAR",

        previousPrice,
        nextPrice,
        priceDropAmount,
        priceChangePercent,
        operationKey,
      }).catch(
        (notificationError) => {
          console.error(
            "[AUTODEAR][LISTING_PRICE_REDUCTION][NOTIFY_ERROR]",
            {
              listingId,
              operationKey,
              message:
                notificationError
                  ?.message ||
                String(
                  notificationError
                ),
            }
          );
        }
      );

      return res.json({
        ok: true,
        duplicate: false,

        listingId,

        previousPrice,

        price:
          nextPrice,

        priceDropAmount,

        priceChangePercent,

        cumulativeDropPercent,

        reductionBasePrice,

        pricePlanActive:
          pricePlanStillActive,

        changedAt,

        badgeVisibleUntil,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][LISTING_PRICE_REDUCTION][FATAL]",
        {
          listingId,
          operationKey,
          message:
            error?.message ||
            String(error),
          ms:
            Date.now() -
            startedAt,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "LISTING_PRICE_REDUCTION_FAILED",
      });
    }
  }
);


// ============================================================
// AUTODEAR LISTINGS — GRADUAL PRICE REDUCTION
// Сервер постепенно ведёт цену от start_price к target_price.
// Телефон продавца может быть выключен.
// ============================================================

const AUTODEAR_LISTING_PRICE_PLAN_DURATIONS =
  new Set([
    3,
    5,
    7,
    10,
    14,
    30,
  ]);

const AUTODEAR_LISTING_PRICE_PLAN_DAY_MS =
  24 *
  60 *
  60 *
  1000;

const AUTODEAR_LISTING_PRICE_PLAN_INTERVAL_MS =
  60 * 1000;

let autodearListingPricePlanSchedulerRunning =
  false;


function createAutodearListingPricePlanId() {
  return [
    "priceplan",
    Date.now()
      .toString(36),
    Math.random()
      .toString(36)
      .slice(
        2,
        14
      ),
  ].join("_");
}


function getAutodearListingPricePlanPrice(
  plan,
  requestedStep
) {
  const startPrice =
    Math.round(
      Number(
        plan?.start_price ||
        plan?.startPrice ||
        0
      )
    );

  const targetPrice =
    Math.round(
      Number(
        plan?.target_price ||
        plan?.targetPrice ||
        0
      )
    );

  const totalSteps =
    Math.max(
      1,
      Math.round(
        Number(
          plan?.total_steps ||
          plan?.totalSteps ||
          plan?.duration_days ||
          plan?.durationDays ||
          1
        )
      )
    );

  const step =
    Math.min(
      totalSteps,
      Math.max(
        0,
        Math.round(
          Number(
            requestedStep ||
            0
          )
        )
      )
    );

  if (
    step <= 0
  ) {
    return startPrice;
  }

  if (
    step >= totalSteps
  ) {
    return targetPrice;
  }

  const totalDrop =
    startPrice -
    targetPrice;

  return Math.max(
    targetPrice,
    Math.round(
      startPrice -
      (
        totalDrop *
        step
      ) /
      totalSteps
    )
  );
}


async function cancelActiveAutodearListingPricePlan({
  listingId,
  ownerId,
  reason,
}) {
  if (
    !supabaseServiceRole ||
    !listingId
  ) {
    return null;
  }

  const nowIso =
    new Date()
      .toISOString();

  let query =
    supabaseServiceRole
      .from(
        "listing_price_reduction_plans"
      )
      .update({
        status:
          "cancelled",

        cancelled_at:
          nowIso,

        cancel_reason:
          String(
            reason ||
            "CANCELLED"
          ),

        updated_at:
          nowIso,
      })
      .eq(
        "listing_id",
        String(
          listingId
        )
      )
      .eq(
        "status",
        "active"
      );

  if (ownerId) {
    query =
      query.eq(
        "owner_id",
        String(
          ownerId
        )
      );
  }

  const {
    data,
    error,
  } =
    await query
      .select("*");

  if (error) {
    throw error;
  }

  return Array.isArray(
    data
  )
    ? data[0] || null
    : null;
}


async function executeAutodearListingPricePlan(
  plan
) {
  const planId =
    String(
      plan?.id || ""
    ).trim();

  const listingId =
    String(
      plan?.listing_id ||
      ""
    ).trim();

  const ownerId =
    String(
      plan?.owner_id ||
      ""
    ).trim();

  if (
    !planId ||
    !listingId ||
    !ownerId
  ) {
    return;
  }

  const completedSteps =
    Math.max(
      0,
      Math.round(
        Number(
          plan?.completed_steps ||
          0
        )
      )
    );

  const totalSteps =
    Math.max(
      1,
      Math.round(
        Number(
          plan?.total_steps ||
          plan?.duration_days ||
          1
        )
      )
    );

  const startedAtMs =
    new Date(
      plan?.started_at ||
      plan?.created_at ||
      Date.now()
    ).getTime();

  const durationDays =
    Math.max(
      1,
      Math.round(
        Number(
          plan?.duration_days ||
          totalSteps
        )
      )
    );

  /*
   * Новые gradual-планы:
   *
   * total_steps = duration_days + 1
   *
   * Первый шаг выполняется сразу,
   * остальные — каждые 24 часа.
   *
   * Старые планы сохраняют прежнюю
   * схему и не меняют поведение.
   */
  const immediateFirstStep =
    totalSteps ===
    durationDays + 1;

  const elapsedSteps =
    immediateFirstStep
      ? Math.max(
          1,
          Math.floor(
            (
              Date.now() -
              startedAtMs
            ) /
            AUTODEAR_LISTING_PRICE_PLAN_DAY_MS
          ) +
          1
        )
      : Math.max(
          1,
          Math.floor(
            (
              Date.now() -
              startedAtMs
            ) /
            AUTODEAR_LISTING_PRICE_PLAN_DAY_MS
          )
        );

  const nextStep =
    Math.min(
      totalSteps,
      Math.max(
        completedSteps +
        1,
        elapsedSteps
      )
    );

  const expectedCurrentPrice =
    getAutodearListingPricePlanPrice(
      plan,
      completedSteps
    );

  const scheduledNextPrice =
    getAutodearListingPricePlanPrice(
      plan,
      nextStep
    );

  const {
    data: listing,
    error: listingError,
  } =
    await supabaseServiceRole
      .from("listings")
      .select(
        [
          "id",
          "owner_id",
          "title",
          "price",
          "status",
          "extra_fields",
          "payload",
          "updated_at",
        ].join(",")
      )
      .eq(
        "id",
        listingId
      )
      .maybeSingle();

  if (listingError) {
    throw listingError;
  }

  if (!listing) {
    await cancelActiveAutodearListingPricePlan({
      listingId,
      ownerId,
      reason:
        "LISTING_NOT_FOUND",
    });

    return;
  }

  if (
    String(
      listing?.owner_id ||
      listing?.payload
        ?.ownerId ||
      ""
    ).trim() !==
    ownerId
  ) {
    await cancelActiveAutodearListingPricePlan({
      listingId,
      ownerId,
      reason:
        "OWNER_CHANGED",
    });

    return;
  }

  if (
    String(
      listing?.status ||
      ""
    ).toLowerCase() !==
    "active"
  ) {
    await cancelActiveAutodearListingPricePlan({
      listingId,
      ownerId,
      reason:
        "LISTING_NOT_ACTIVE",
    });

    return;
  }

  const currentPrice =
    Math.round(
      Number(
        listing?.price ||
        listing?.payload
          ?.price ||
        0
      )
    );

  /*
   * Если продавец самостоятельно изменил цену,
   * старый автоплан больше не имеет права её
   * перезаписывать.
   */
  if (
    currentPrice !==
    expectedCurrentPrice
  ) {
    await cancelActiveAutodearListingPricePlan({
      listingId,
      ownerId,
      reason:
        "PRICE_CHANGED_EXTERNALLY",
    });

    console.log(
      "[AUTODEAR][LISTING_PRICE_PLAN][CANCELLED_EXTERNAL_CHANGE]",
      {
        planId,
        listingId,
        expectedCurrentPrice,
        currentPrice,
      }
    );

    return;
  }

  const nowIso =
    new Date()
      .toISOString();

  /*
   * На очень маленьком общем снижении округление
   * может дать ту же цену на промежуточном шаге.
   * Тогда двигаем сам план, но бессмысленную запись
   * объявления не делаем.
   */
  if (
    scheduledNextPrice >=
    currentPrice
  ) {
    const completed =
      nextStep >=
      totalSteps;

    const nextRunAt =
      new Date(
        startedAtMs +
        (
          (
            immediateFirstStep
              ? Math.min(
                  durationDays,
                  nextStep
                )
              : Math.min(
                  totalSteps,
                  nextStep + 1
                )
          ) *
          AUTODEAR_LISTING_PRICE_PLAN_DAY_MS
        )
      ).toISOString();

    await supabaseServiceRole
      .from(
        "listing_price_reduction_plans"
      )
      .update({
        completed_steps:
          nextStep,

        status:
          completed
            ? "completed"
            : "active",

        last_run_at:
          nowIso,

        next_run_at:
          nextRunAt,

        completed_at:
          completed
            ? nowIso
            : null,

        updated_at:
          nowIso,

        last_error:
          null,
      })
      .eq(
        "id",
        planId
      )
      .eq(
        "status",
        "active"
      )
      .eq(
        "completed_steps",
        completedSteps
      );

    return;
  }

  const payload =
    listing?.payload &&
    typeof listing.payload ===
      "object"
      ? listing.payload
      : {};

  const rowExtraFields =
    listing?.extra_fields &&
    typeof listing
      .extra_fields ===
      "object"
      ? listing.extra_fields
      : {};

  const payloadExtraFields =
    payload?.extraFields &&
    typeof payload
      .extraFields ===
      "object"
      ? payload.extraFields
      : {};

  /*
   * Отдельная колонка extra_fields считается
   * более свежим источником истины.
   */
  const currentExtraFields = {
    ...payloadExtraFields,
    ...rowExtraFields,
  };

  const currentTracking =
    currentExtraFields
      ?.priceTracking &&
    typeof currentExtraFields
      .priceTracking ===
      "object"
      ? currentExtraFields
          .priceTracking
      : {};

  const priceChangeAmount =
    scheduledNextPrice -
    currentPrice;

  const priceDropAmount =
    currentPrice -
    scheduledNextPrice;

  const priceChangePercent =
    Math.max(
      1,
      Math.round(
        (
          priceDropAmount /
          currentPrice
        ) *
        100
      )
    );

  const sameTrackedPlan =
    String(
      currentTracking
        ?.gradualPlan
        ?.id ||
      ""
    ) ===
    planId;

  const trackedHumanStartPrice =
    Math.round(
      Number(
        sameTrackedPlan
          ? currentTracking
              ?.gradualPlan
              ?.startPrice ||
            currentTracking
              ?.reductionBasePrice ||
            0
          : 0
      )
    );

  const reductionBasePrice =
    trackedHumanStartPrice > 0
      ? trackedHumanStartPrice
      : Math.round(
          Number(
            plan?.start_price ||
            currentPrice
          )
        );

  const cumulativeDropPercent =
    Math.max(
      1,
      Math.round(
        (
          (
            reductionBasePrice -
            scheduledNextPrice
          ) /
          reductionBasePrice
        ) *
          100
      )
    );

  const badgeVisibleUntil =
    new Date(
      Date.now() +
      7 *
      24 *
      60 *
      60 *
      1000
    ).toISOString();

  const operationKey =
    [
      "gradual-price",
      planId,
      `step-${nextStep}`,
    ].join(":");

  const historyEntry = {
    from:
      currentPrice,

    to:
      scheduledNextPrice,

    amount:
      priceChangeAmount,

    percent:
      priceChangePercent,

    direction:
      "down",

    changedAt:
      nowIso,

    operationKey,

    gradualPlanId:
      planId,

    gradualStep:
      nextStep,

    gradualTotalSteps:
      totalSteps,
  };

  const currentHistory =
    Array.isArray(
      currentTracking
        ?.history
    )
      ? currentTracking
          .history
      : [];

  const planCompleted =
    nextStep >=
      totalSteps ||
    scheduledNextPrice <=
      Number(
        plan?.target_price ||
        0
      );

  const nextRunAt =
    new Date(
      startedAtMs +
      (
        (
          immediateFirstStep
            ? Math.min(
                durationDays,
                nextStep
              )
            : Math.min(
                totalSteps,
                nextStep + 1
              )
        ) *
        AUTODEAR_LISTING_PRICE_PLAN_DAY_MS
      )
    ).toISOString();

  const nextTracking = {
    ...currentTracking,

    previousPrice:
      currentPrice,

    currentPrice:
      scheduledNextPrice,

    priceChangeAmount,

    priceChangePercent,

    reductionBasePrice,

    cumulativeDropPercent,

    direction:
      "down",

    changedAt:
      nowIso,

    badgeVisibleUntil,

    lastOperationKey:
      operationKey,

    gradualPlan: {
      id:
        planId,

      active:
        !planCompleted,

      startPrice:
        reductionBasePrice,

      targetPrice:
        Number(
          plan?.target_price ||
          0
        ),

      durationDays:
        Number(
          plan?.duration_days ||
          totalSteps
        ),

      completedSteps:
        nextStep,

      totalSteps,

      startedAt:
        plan?.started_at ||
        null,

      nextRunAt:
        planCompleted
          ? null
          : nextRunAt,
    },

    history: [
      historyEntry,
      ...currentHistory,
    ].slice(
      0,
      20
    ),
  };

  const nextExtraFields = {
    ...currentExtraFields,

    priceTracking:
      nextTracking,
  };

  const nextPayload = {
    ...payload,

    price:
      String(
        scheduledNextPrice
      ),

    extraFields:
      nextExtraFields,
  };

  /*
   * Оптимистический UPDATE защищает от двух
   * серверов, которые одновременно увидели один
   * и тот же due-план.
   */
  const {
    data: updatedListing,
    error: updateError,
  } =
    await supabaseServiceRole
      .from("listings")
      .update({
        price:
          scheduledNextPrice,

        extra_fields:
          nextExtraFields,

        payload:
          nextPayload,

        updated_at:
          nowIso,
      })
      .eq(
        "id",
        listingId
      )
      .eq(
        "owner_id",
        ownerId
      )
      .eq(
        "price",
        currentPrice
      )
      .select(
        "id,owner_id,title,price,status,extra_fields,payload,updated_at"
      )
      .maybeSingle();

  if (updateError) {
    throw updateError;
  }

  if (!updatedListing) {
    /*
     * Кто-то успел изменить цену раньше нас.
     * Следующий sweep увидит рассинхрон и отменит
     * старый план.
     */
    return;
  }

  const {
    data: updatedPlan,
    error: planUpdateError,
  } =
    await supabaseServiceRole
      .from(
        "listing_price_reduction_plans"
      )
      .update({
        completed_steps:
          nextStep,

        status:
          planCompleted
            ? "completed"
            : "active",

        last_run_at:
          nowIso,

        next_run_at:
          nextRunAt,

        completed_at:
          planCompleted
            ? nowIso
            : null,

        updated_at:
          nowIso,

        last_error:
          null,
      })
      .eq(
        "id",
        planId
      )
      .eq(
        "status",
        "active"
      )
      .eq(
        "completed_steps",
        completedSteps
      )
      .select("*")
      .maybeSingle();

  if (planUpdateError) {
    throw planUpdateError;
  }

  console.log(
    "[AUTODEAR][LISTING_PRICE_PLAN][STEP_SAVED]",
    {
      planId,
      listingId,
      nextStep,
      totalSteps,
      currentPrice,
      scheduledNextPrice,
      planCompleted,
    }
  );

  /*
   * Не спамим избранное каждый день.
   *
   * Push/внутреннее уведомление:
   * - на первом фактическом снижении;
   * - когда достигнута конечная цена.
   */
  const shouldNotify =
    nextStep === 1 ||
    planCompleted;

  if (
    shouldNotify &&
    updatedPlan
  ) {
    void notifyAutodearListingPriceReduced({
      listingId,

      ownerId,

      title:
        updatedListing?.title ||
        listing?.title ||
        "Объявление AUTODEAR",

      previousPrice:
        currentPrice,

      nextPrice:
        scheduledNextPrice,

      priceDropAmount,

      priceChangePercent,

      operationKey,
    }).catch(
      (notificationError) => {
        console.error(
          "[AUTODEAR][LISTING_PRICE_PLAN][NOTIFY_ERROR]",
          {
            planId,
            listingId,
            message:
              notificationError
                ?.message ||
              String(
                notificationError
              ),
          }
        );
      }
    );
  }
}


async function runAutodearListingPricePlanSweep() {
  if (
    autodearListingPricePlanSchedulerRunning
  ) {
    return;
  }

  if (!supabaseServiceRole) {
    return;
  }

  autodearListingPricePlanSchedulerRunning =
    true;

  try {
    const nowIso =
      new Date()
        .toISOString();

    const {
      data: plans,
      error,
    } =
      await supabaseServiceRole
        .from(
          "listing_price_reduction_plans"
        )
        .select("*")
        .eq(
          "status",
          "active"
        )
        .lte(
          "next_run_at",
          nowIso
        )
        .order(
          "next_run_at",
          {
            ascending:
              true,
          }
        )
        .limit(100);

    if (error) {
      throw error;
    }

    for (
      const plan of
      Array.isArray(plans)
        ? plans
        : []
    ) {
      try {
        await executeAutodearListingPricePlan(
          plan
        );
      } catch (planError) {
        console.error(
          "[AUTODEAR][LISTING_PRICE_PLAN][STEP_ERROR]",
          {
            planId:
              plan?.id,
            listingId:
              plan?.listing_id,
            message:
              planError?.message ||
              String(
                planError
              ),
          }
        );

        try {
          await supabaseServiceRole
            .from(
              "listing_price_reduction_plans"
            )
            .update({
              last_error:
                planError?.message ||
                String(
                  planError
                ),

              updated_at:
                new Date()
                  .toISOString(),
            })
            .eq(
              "id",
              String(
                plan?.id ||
                ""
              )
            )
            .eq(
              "status",
              "active"
            );
        } catch {
          // Основная ошибка уже записана в лог.
        }
      }
    }
  } catch (error) {
    console.error(
      "[AUTODEAR][LISTING_PRICE_PLAN][SWEEP_ERROR]",
      {
        message:
          error?.message ||
          String(error),
      }
    );
  } finally {
    autodearListingPricePlanSchedulerRunning =
      false;
  }
}


function startAutodearListingPricePlanScheduler() {
  const run = () => {
    runAutodearListingPricePlanSweep()
      .catch(
        (error) => {
          console.error(
            "[AUTODEAR][LISTING_PRICE_PLAN][UNHANDLED]",
            error
          );
        }
      );
  };

  setTimeout(
    run,
    7000
  );

  const timer =
    setInterval(
      run,
      AUTODEAR_LISTING_PRICE_PLAN_INTERVAL_MS
    );

  if (
    typeof timer.unref ===
    "function"
  ) {
    timer.unref();
  }

  console.log(
    "[AUTODEAR][LISTING_PRICE_PLAN][SCHEDULER_STARTED]"
  );
}


/*
 * Получить активный план владельца.
 */
app.get(
  "/api/listings/:listingId/price-reduction-plan",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(
        req
      );

    const authUserId =
      String(
        authResult?.user?.id ||
        ""
      ).trim();

    if (!authUserId) {
      return res
        .status(401)
        .json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
    }

    if (!supabaseServiceRole) {
      return res
        .status(503)
        .json({
          ok: false,
          error:
            "PRICE_PLAN_SERVICE_NOT_CONFIGURED",
        });
    }

    const listingId =
      String(
        req.params
          ?.listingId ||
        ""
      ).trim();

    try {
      const {
        data: plan,
        error,
      } =
        await supabaseServiceRole
          .from(
            "listing_price_reduction_plans"
          )
          .select("*")
          .eq(
            "listing_id",
            listingId
          )
          .eq(
            "owner_id",
            authUserId
          )
          .eq(
            "status",
            "active"
          )
          .maybeSingle();

      if (error) {
        throw error;
      }

      return res.json({
        ok: true,
        plan:
          plan || null,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][LISTING_PRICE_PLAN][GET_ERROR]",
        error
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "PRICE_PLAN_GET_FAILED",
        });
    }
  }
);


/*
 * Запустить постепенное снижение.
 */
app.post(
  "/api/listings/:listingId/price-reduction-plan",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(
        req
      );

    const authUserId =
      String(
        authResult?.user?.id ||
        ""
      ).trim();

    if (!authUserId) {
      return res
        .status(401)
        .json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
    }

    if (!supabaseServiceRole) {
      return res
        .status(503)
        .json({
          ok: false,
          error:
            "PRICE_PLAN_SERVICE_NOT_CONFIGURED",
        });
    }

    const listingId =
      String(
        req.params
          ?.listingId ||
        ""
      ).trim();

    const targetPrice =
      Math.round(
        Number(
          req.body
            ?.targetPrice
        )
      );

    const durationDays =
      Math.round(
        Number(
          req.body
            ?.durationDays
        )
      );

    const operationKey =
      String(
        req.body
          ?.operationKey ||
        ""
      ).trim();

    if (
      !listingId ||
      !Number.isFinite(
        targetPrice
      ) ||
      targetPrice <= 0 ||
      !AUTODEAR_LISTING_PRICE_PLAN_DURATIONS
        .has(
          durationDays
        ) ||
      !operationKey ||
      operationKey.length >
        220
    ) {
      return res
        .status(400)
        .json({
          ok: false,
          error:
            "INVALID_PRICE_PLAN",
        });
    }

    try {
      /*
       * Идемпотентный повтор той же кнопки.
       */
      const {
        data: duplicatePlan,
        error: duplicateError,
      } =
        await supabaseServiceRole
          .from(
            "listing_price_reduction_plans"
          )
          .select("*")
          .eq(
            "owner_id",
            authUserId
          )
          .eq(
            "operation_key",
            operationKey
          )
          .maybeSingle();

      if (duplicateError) {
        throw duplicateError;
      }

      if (duplicatePlan) {
        return res.json({
          ok: true,
          duplicate:
            true,
          plan:
            duplicatePlan,
        });
      }

      const {
        data: listing,
        error: listingError,
      } =
        await supabaseServiceRole
          .from("listings")
          .select(
            "id,owner_id,title,price,status,payload,extra_fields"
          )
          .eq(
            "id",
            listingId
          )
          .maybeSingle();

      if (listingError) {
        throw listingError;
      }

      if (!listing) {
        return res
          .status(404)
          .json({
            ok: false,
            error:
              "LISTING_NOT_FOUND",
          });
      }

      const listingOwnerId =
        String(
          listing
            ?.owner_id ||
          listing?.payload
            ?.ownerId ||
          ""
        ).trim();

      if (
        listingOwnerId !==
        authUserId
      ) {
        return res
          .status(403)
          .json({
            ok: false,
            error:
              "LISTING_OWNER_FORBIDDEN",
          });
      }

      if (
        String(
          listing?.status ||
          ""
        ).toLowerCase() !==
        "active"
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "LISTING_NOT_ACTIVE",
          });
      }

      const startPrice =
        Math.round(
          Number(
            listing?.price ||
            listing?.payload
              ?.price ||
            0
          )
        );

      if (
        !Number.isFinite(
          startPrice
        ) ||
        startPrice <= 0
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "LISTING_CURRENT_PRICE_INVALID",
          });
      }

      if (
        targetPrice >=
        startPrice
      ) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "TARGET_PRICE_MUST_BE_LOWER",
            currentPrice:
              startPrice,
          });
      }

      const {
        data: activePlan,
        error: activeError,
      } =
        await supabaseServiceRole
          .from(
            "listing_price_reduction_plans"
          )
          .select("*")
          .eq(
            "listing_id",
            listingId
          )
          .eq(
            "status",
            "active"
          )
          .maybeSingle();

      if (activeError) {
        throw activeError;
      }

      if (activePlan) {
        return res
          .status(409)
          .json({
            ok: false,
            error:
              "PRICE_PLAN_ALREADY_ACTIVE",
            plan:
              activePlan,
          });
      }

      const startedAt =
        new Date();

      const nextRunAt =
        new Date(
          startedAt.getTime() +
          AUTODEAR_LISTING_PRICE_PLAN_DAY_MS
        );

      const plan = {
        id:
          createAutodearListingPricePlanId(),

        listing_id:
          listingId,

        owner_id:
          authUserId,

        start_price:
          startPrice,

        target_price:
          targetPrice,

        duration_days:
          durationDays,

        total_steps:
          durationDays + 1,

        completed_steps:
          0,

        status:
          "active",

        operation_key:
          operationKey,

        started_at:
          startedAt
            .toISOString(),

        next_run_at:
          nextRunAt
            .toISOString(),

        created_at:
          startedAt
            .toISOString(),

        updated_at:
          startedAt
            .toISOString(),
      };

      const {
        data: insertedPlan,
        error: insertError,
      } =
        await supabaseServiceRole
          .from(
            "listing_price_reduction_plans"
          )
          .insert(plan)
          .select("*")
          .single();

      if (insertError) {
        throw insertError;
      }

      /*
       * Первый фактический шаг выполняется
       * непосредственно при создании плана.
       *
       * next_run_at уже установлен на +24 часа,
       * поэтому scheduler не конкурирует
       * с этим немедленным шагом.
       */
      await executeAutodearListingPricePlan(
        insertedPlan
      );

      const {
        data: refreshedPlan,
        error: refreshedPlanError,
      } =
        await supabaseServiceRole
          .from(
            "listing_price_reduction_plans"
          )
          .select("*")
          .eq(
            "id",
            insertedPlan.id
          )
          .maybeSingle();

      if (refreshedPlanError) {
        throw refreshedPlanError;
      }

      const responsePlan =
        refreshedPlan ||
        insertedPlan;

      console.log(
        "[AUTODEAR][LISTING_PRICE_PLAN][CREATED]",
        {
          planId:
            responsePlan?.id,

          completedSteps:
            Number(
              responsePlan
                ?.completed_steps ||
              0
            ),
          listingId,
          ownerId:
            authUserId,
          startPrice,
          targetPrice,
          durationDays,
          nextRunAt:
            nextRunAt
              .toISOString(),
        }
      );

      return res.json({
        ok: true,

        duplicate:
          false,

        plan:
          responsePlan,

        firstStepApplied:
          Number(
            responsePlan
              ?.completed_steps ||
            0
          ) >= 1,

        estimatedDailyDrop:
          Math.round(
            (
              startPrice -
              targetPrice
            ) /
            (
              durationDays + 1
            )
          ),
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][LISTING_PRICE_PLAN][CREATE_ERROR]",
        {
          listingId,
          message:
            error?.message ||
            String(error),
        }
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "PRICE_PLAN_CREATE_FAILED",
        });
    }
  }
);


/*
 * Отменить постепенное снижение.
 */
app.post(
  "/api/listings/:listingId/price-reduction-plan/cancel",
  async (req, res) => {
    const authResult =
      await resolveAuthenticatedUser(
        req
      );

    const authUserId =
      String(
        authResult?.user?.id ||
        ""
      ).trim();

    if (!authUserId) {
      return res
        .status(401)
        .json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
    }

    try {
      const cancelled =
        await cancelActiveAutodearListingPricePlan({
          listingId:
            String(
              req.params
                ?.listingId ||
              ""
            ),

          ownerId:
            authUserId,

          reason:
            "USER_CANCELLED",
        });

      return res.json({
        ok: true,
        cancelled:
          Boolean(
            cancelled
          ),
        plan:
          cancelled,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][LISTING_PRICE_PLAN][CANCEL_ERROR]",
        error
      );

      return res
        .status(500)
        .json({
          ok: false,
          error:
            "PRICE_PLAN_CANCEL_FAILED",
        });
    }
  }
);


// ============================================================
// AUTODEAR ADS — REAL SERVER WALLET
// Supabase is the source of truth.
// Client can read the wallet through AUTODEAR API,
// but cannot modify the financial tables directly.
// ============================================================


// ============================================================
// AUTODEAR CENTRAL WALLET — PERSONAL / BUSINESS
//
// Supabase is the financial source of truth.
//
// One owner may have two independent wallets:
//   personal
//   business
//
// The client may READ financial state through AUTODEAR API,
// but must never create money locally.
// ============================================================

// V35.37: read access ONLY for a business linked by a verified password flow.
// Never allow personal-wallet access via account_links; never grant charge rights.
async function canReadLinkedBusinessWalletV3537(authUserId, walletOwnerId) {
  if (!supabase || !authUserId || !walletOwnerId) return false;
  const { data: ownedBusinesses, error: businessError } = await supabase
    .from("business_accounts").select("id")
    .eq("auth_user_id", walletOwnerId);
  if (businessError || !Array.isArray(ownedBusinesses) || !ownedBusinesses.length) return false;
  const allowedIds = ownedBusinesses.map((row) => String(row.id)).filter(Boolean);
  if (!allowedIds.length) return false;
  // AUTODEAR_V114_STABLE_DASHBOARD_ACCOUNTS_WALLET
  // /api/account/link-existing stores station.id in account_links.business_id.
  // A verified password-linked business must be readable, but ONLY when the
  // linked station actually belongs to walletOwnerId. Never grant write access.
  const { data: ownedStationsV114, error: stationsErrorV114 } = await supabase
    .from("stations")
    .select("id")
    .eq("owner_id", walletOwnerId);
  if (stationsErrorV114) return false;
  const stationIdsV114 = (Array.isArray(ownedStationsV114) ? ownedStationsV114 : [])
    .map((row) => String(row?.id || "").trim()).filter(Boolean);
  // Existing verified links may refer to business_accounts.id or owner Auth UUID.
  const permittedBusinessKeysV3541 = [...new Set([
    ...allowedIds, ...stationIdsV114, String(walletOwnerId)
  ])];
  const { data: verifiedLinks, error: linkError } = await supabase
    .from("account_links")
    .select("id")
    .eq("owner_auth_user_id", authUserId)
    .eq("linked_auth_user_id", walletOwnerId)
    .eq("link_type", "business")
    .not("verified_at", "is", null)
    .in("business_id", permittedBusinessKeysV3541)
    .limit(1);
  return !linkError && Array.isArray(verifiedLinks) && verifiedLinks.length > 0;
}

app.get("/api/wallet/:walletType/:ownerId", async (req, res) => {
  // AUTODEAR_SERVER_WALLET_TRACE_V1
  const walletTraceStartedV1 = Date.now();
  console.log("[AUTODEAR][WALLET_TRACE][START]", {
    walletType: String(req.params?.walletType || ""),
  });
  const authResult =
    await resolveAuthenticatedUser(req);
  console.log("[AUTODEAR][WALLET_TRACE][AUTH_DONE]", {
    ms: Date.now() - walletTraceStartedV1,
    authenticated: Boolean(authResult?.user?.id),
  });

  const authUserId =
    String(
      authResult?.user?.id || ""
    ).trim();

  if (!authUserId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  try {
    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    const ownerId = String(
      req.params?.ownerId || ""
    ).trim();

    const walletType = String(
      req.params?.walletType || ""
    )
      .trim()
      .toLowerCase();

    if (!ownerId) {
      return res.status(400).json({
        ok: false,
        error: "OWNER_ID_REQUIRED",
      });
    }

    /*
     * Финансовые данные доступны только
     * владельцу текущей авторизованной сессии.
     */
    const allowedLinkedReadV3537 = walletType === "business" && ownerId !== authUserId
      ? await canReadLinkedBusinessWalletV3537(authUserId, ownerId)
      : false;
    if (ownerId !== authUserId && !allowedLinkedReadV3537) {
      console.warn(
        "[AUTODEAR][WALLET][GET_OWNER_MISMATCH]",
        {
          authUserId,
          ownerId,
          walletType,
        }
      );

      return res.status(403).json({
        ok: false,
        error:
          "WALLET_OWNER_FORBIDDEN",
      });
    }

    if (
      walletType !== "personal" &&
      walletType !== "business"
    ) {
      return res.status(400).json({
        ok: false,
        error: "INVALID_WALLET_TYPE",
      });
    }

    const {
      data: wallet,
      error: walletError,
    } = await supabase
      .from("wallets")
      .select(
        "owner_id,wallet_type,owner_type,balance,updated_at"
      )
      .eq(
        "owner_id",
        ownerId
      )
      .eq(
        "wallet_type",
        walletType
      )
      .maybeSingle();
    console.log("[AUTODEAR][WALLET_TRACE][BALANCE_DONE]", {
      ms: Date.now() - walletTraceStartedV1,
      hasWallet: Boolean(wallet),
      hasError: Boolean(walletError),
    });

    if (walletError) {
      console.error(
        "[AUTODEAR][WALLET][GET_ERROR]",
        {
          ownerId,
          walletType,
          code:
            walletError.code,
          message:
            walletError.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error: "WALLET_GET_ERROR",
      });
    }

    const {
      data: transactions,
      error: transactionsError,
    } = await supabase
      .from("wallet_transactions")
      .select(
        "id,owner_id,wallet_type,type,title,amount,balance_after,method,external_payment_id,created_at"
      )
      .eq(
        "owner_id",
        ownerId
      )
      .eq(
        "wallet_type",
        walletType
      )
      .order(
        "created_at",
        {
          ascending: false,
        }
      )
      .limit(100);
    console.log("[AUTODEAR][WALLET_TRACE][HISTORY_DONE]", {
      ms: Date.now() - walletTraceStartedV1,
      count: Array.isArray(transactions) ? transactions.length : null,
      hasError: Boolean(transactionsError),
    });

    if (transactionsError) {
      console.error(
        "[AUTODEAR][WALLET][TRANSACTIONS_GET_ERROR]",
        {
          ownerId,
          walletType,
          code:
            transactionsError.code,
          message:
            transactionsError.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "WALLET_TRANSACTIONS_GET_ERROR",
      });
    }

    /*
     * Если отдельного кошелька ещё нет,
     * возвращаем корректный пустой кошелёк.
     *
     * GET никогда не создаёт финансовую запись.
     * Она появится при первой реальной операции.
     */
    const result = {
      wallet: {
        ownerId,

        walletType,

        ownerType:
          wallet?.owner_type ||
          (
            walletType === "business"
              ? "business"
              : "user"
          ),

        balance:
          Number(
            wallet?.balance || 0
          ),

        updatedAt:
          wallet?.updated_at ||
          null,
      },

      transactions:
        (transactions || []).map(
          (item) => ({
            id:
              item.id,

            ownerId:
              item.owner_id,

            walletType:
              item.wallet_type,

            type:
              item.type,

            title:
              item.title,

            amount:
              Number(
                item.amount || 0
              ),

            balanceAfter:
              Number(
                item.balance_after || 0
              ),

            method:
              item.method ||
              undefined,

            externalPaymentId:
              item.external_payment_id ||
              undefined,

            createdAt:
              item.created_at,
          })
        ),
    };

    console.log(
      "[AUTODEAR][WALLET][GET_OK]",
      {
        ownerId,
        walletType,
        balance:
          result.wallet.balance,
        transactions:
          result.transactions.length,
        exists:
          Boolean(wallet),
      }
    );

    return res.json({
      ok: true,
      ...result,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][WALLET][GET_FATAL]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        error?.message ||
        "WALLET_GET_FATAL",
    });
  }
});


// AUTODEAR_V3550B_QUOTE_SERVER_V1
// Только проверка и расчёт. Денежных операций здесь нет.
// AUTODEAR_PROMOTION_AUTH_FAST_V9
// Signed-JWT auth for promotion routes only.
// Database purchase permissions remain unchanged.
app.post('/api/listings/:listingId/promotion/quote', async (req, res) => {
  const authResult = await resolveReferralAuthenticatedUser(req);
  const actorId = String(authResult?.user?.id || '').trim();

  if (!actorId)
    return res.status(401).json({ok:false,error:'AUTH_REQUIRED'});

  if (!supabaseServiceRole)
    return res.status(503).json({ok:false,error:'SERVICE_ROLE_MISSING'});

  const listingId = String(req.params.listingId || '').trim();
  const codes = Array.isArray(req.body?.services) ? req.body.services : [];
  const validCodes = new Set([
    'raise24h','highlight7days','vip7days','wide7days','turbo7days'
  ]);

  if (!listingId || listingId.length > 160 ||
      !codes.length || codes.length > 5 ||
      codes.some(c => typeof c !== 'string' || !validCodes.has(c)) ||
      new Set(codes).size !== codes.length) {
    return res.status(400).json({
      ok:false,error:'PROMOTION_SELECTION_INVALID'
    });
  }

  try {
    const {data:listing,error:listingError} =
      await supabaseServiceRole.from('listings')
        .select('id,owner_id,status,category_id,extra_fields,payload,type')
        .eq('id',listingId).maybeSingle();

    if (listingError) throw listingError;

    if (!listing)
      return res.status(404).json({ok:false,error:'LISTING_NOT_FOUND'});

    if (String(listing.status||'').toLowerCase() !== 'active')
      return res.status(409).json({ok:false,error:'LISTING_NOT_ACTIVE'});

    const ownerId = String(listing.owner_id||'').trim();

    if (!ownerId)
      return res.status(409).json({ok:false,error:'LISTING_OWNER_MISSING'});

    // Проверяем подтверждённую связь, если объявление чужого бизнеса.
    if (ownerId !== actorId) {
      const {data:biz,error:bizErr} =
        await supabaseServiceRole.from('business_accounts')
          .select('id').eq('auth_user_id',ownerId);

      if (bizErr) throw bizErr;

      if (!Array.isArray(biz) || !biz.length)
        return res.status(403).json({
          ok:false,error:'LINKED_BUSINESS_REQUIRED'
        });

      const ids = [...new Set([
        ownerId,
        ...biz.map(b=>String(b.id))
      ])];

      const {data:links,error:linkErr} =
        await supabaseServiceRole.from('account_links')
          .select('id')
          .eq('owner_auth_user_id',actorId)
          .eq('linked_auth_user_id',ownerId)
          .eq('link_type','business')
          .not('verified_at','is',null)
          .in('business_id',ids).limit(1);

      if (linkErr) throw linkErr;

      if (!links?.length)
        return res.status(403).json({
          ok:false,error:'LINKED_BUSINESS_FORBIDDEN'
        });
    }

    // Источник цен — действующие настройки Supabase.
    const {data:setting,error:settingsErr} =
      await supabaseServiceRole.from('app_settings')
        .select('value')
        .eq('key','pricing_config').maybeSingle();

    if (settingsErr) throw settingsErr;

    const conf = setting?.value;

    if (!conf || typeof conf !== 'object')
      return res.status(503).json({
        ok:false,error:'PROMOTION_PRICE_NOT_CONFIGURED'
      });

    const p = listing.payload || {};
    const extra = listing.extra_fields || p.extraFields || {};
    const norm = v => String(v || '').trim().toLowerCase();

    const category = norm(listing.category_id || p.categoryId);
    const taxonomy = norm(p.taxonomyId || extra.taxonomyId);
    const vehicle = norm(extra.vehicleType || p.type);
    const water = norm(extra.waterType || p.waterType);
    const trailer = norm(
      extra.trailerKind || p.trailerKind ||
      extra.trailerType || p.trailerType
    );

    let priceClass = 'standard';

    if (water === 'yacht' || water === 'motorboat')
      priceClass = 'commercial';
    else if (water)
      priceClass = 'transport';
    else if (
      taxonomy === 'transport.trucks' ||
      taxonomy.startsWith('transport.special.') ||
      [
        'trucks',
        'special',
        'грузовая техника',
        'грузовик',
        'спецтехника'
      ].includes(vehicle) ||
      trailer.includes('полуприцеп') ||
      category === 'business_sale' ||
      category === 'services'
    )
      priceClass = 'commercial';
    else if (category === 'transport')
      priceClass = 'transport';

    const rules = conf.promotionGroups?.[priceClass];
    const promotion = p.promotion || {};

    const fields = {
      raise24h:'raiseUntil',
      highlight7days:'highlightUntil',
      vip7days:'vipUntil',
      wide7days:'wideUntil',
      turbo7days:'turboUntil'
    };

    const items = [];

    for (const code of codes) {
      if (Date.parse(String(promotion[fields[code]] || '')) > Date.now())
        return res.status(409).json({
          ok:false,error:'PROMOTION_ALREADY_ACTIVE',service:code
        });

      const price = Number(rules?.[code]?.price);
      const days = Number(rules?.[code]?.durationDays);

      if (!Number.isSafeInteger(price) ||
          price <= 0 || price > 10000000 ||
          !Number.isSafeInteger(days) ||
          days < 1 || days > 365) {
        return res.status(503).json({
          ok:false,error:'PROMOTION_TARIFF_INVALID',service:code
        });
      }

      items.push({code,price,durationDays:days});
    }

    const total = items.reduce((sum,item)=>sum+item.price,0);

    return res.json({
      ok:true,
      listingId,
      ownerId,
      priceClass,
      items,
      total,
      currency:'RUB',
      paymentEnabled:true
    });
  } catch(error) {
    console.error('[AUTODEAR][PROMOTION][QUOTE_FAILED_V3550B]', {
      listingId,
      message:error?.message || String(error)
    });

    return res.status(503).json({
      ok:false,error:'PROMOTION_QUOTE_FAILED'
    });
  }
});


// AUTODEAR_V3550D_PURCHASE_SERVER_V1
// STAGED: оплата выключена по умолчанию.
// Авторизация определяется только из проверенного JWT.

app.post(
  '/api/listings/:listingId/promotion/purchase',
  async (req, res) => {
    const auth = await resolveReferralAuthenticatedUser(req);
    const actor = String(auth?.user?.id || '').trim();

    if (!actor) {
      return res.status(401).json({
        ok: false,
        error: 'AUTH_REQUIRED'
      });
    }

    if (
      false /* AUTODEAR_LINKED_PROMOTION_PURCHASE_V1 */
    ) {
      return res.status(503).json({
        ok: false,
        error: 'PROMOTION_PURCHASE_NOT_ENABLED'
      });
    }

    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error: 'PROMOTION_SERVICE_UNAVAILABLE'
      });
    }

    const listingId =
      String(req.params?.listingId || '').trim();

    const operationKey =
      String(req.body?.operationKey || '').trim();

    const walletType =
      String(req.body?.walletType || '').trim();

    const services = req.body?.services;

    const valid = new Set([
      'raise24h',
      'highlight7days',
      'vip7days',
      'wide7days',
      'turbo7days'
    ]);

    if (
      !listingId ||
      listingId.length > 160 ||
      !/^listing-promotion:[A-Za-z0-9._:-]{8,192}$/.test(
        operationKey
      ) ||
      !['personal', 'business'].includes(walletType) ||
      !Array.isArray(services) ||
      services.length < 1 ||
      services.length > 5 ||
      services.some(
        x => typeof x !== 'string' || !valid.has(x)
      ) ||
      new Set(services).size !== services.length
    ) {
      return res.status(400).json({
        ok: false,
        error: 'PROMOTION_PURCHASE_REQUEST_INVALID'
      });
    }

    try {
      // Внутри PostgreSQL одной транзакцией:
      // проверка владельца и связи,
      // актуальная цена,
      // списание,
      // обновление объявления,
      // сохранение результата операции.

      const { data, error } =
        await supabaseServiceRole.rpc(
          'autodear_buy_listing_promotion_v3550',
          {
            p_actor_auth_id: actor,
            p_listing_id: listingId,
            p_services: services,
            p_wallet_type: walletType,
            p_operation_key: operationKey
          }
        );

      if (error) {
        const rawError = String(error.message || '');

        const tag =
          rawError.match(/PROMOTION_[A-Z_]+/)?.[0] ||
          'PROMOTION_PURCHASE_FAILED';

        // V377.8.6O: preserve the deployed mobile error contract.
        const publicTag = tag === 'PROMOTION_WALLET_PERMISSION_REQUIRED'
          ? 'PROMOTION_BUSINESS_PAYMENT_FORBIDDEN' : tag;

        const status =
          publicTag.includes('FORBIDDEN') ? 403 :
          tag.includes('NOT_FOUND') ? 404 :
          rawError.includes('INSUFFICIENT_FUNDS') ? 409 :
          (tag.includes('ACTIVE') ||
           tag.includes('CONFLICT')) ? 409 :
          tag.includes('INVALID') ? 400 : 503;

        console.error(
          '[AUTODEAR][PROMOTION][PURCHASE_RPC_ERROR_V3550D]',
          {
            tag,
            pgCode: error.code || null,
            listingId
          }
        );

        return res.status(status).json({
          ok: false,
          error: publicTag
        });
      }

      if (
        !data ||
        data.ok !== true ||
        String(data.listingId || '') !== listingId
      ) {
        return res.status(503).json({
          ok: false,
          error: 'PROMOTION_PURCHASE_RESULT_INVALID'
        });
      }

      return res.json(data);

    } catch (error) {
      console.error(
        '[AUTODEAR][PROMOTION][PURCHASE_FATAL_V3550D]',
        {
          listingId,
          message: String(error?.message || error)
        }
      );

      return res.status(503).json({
        ok: false,
        error: 'PROMOTION_PURCHASE_UNAVAILABLE'
      });
    }
  }
);


// Проверка результата операции БЕЗ списания.
// Отсутствие записи не доказывает отсутствие
// старого платежа через прежний кошелёк.

app.get(
  '/api/listings/:listingId/promotion/order-status',
  async (req, res) => {
    // AUTODEAR_PROMOTION_STATUS_TIMING_V13
    const statusStartedV13 = Date.now();
    console.log('[AUTODEAR][PROMOTION][STATUS_ENTER_V13]', {
      listingSuffix: String(req.params?.listingId || '').slice(-8)
    });
    const auth = await resolveReferralAuthenticatedUser(req);
    console.log('[AUTODEAR][PROMOTION][STATUS_AUTH_V13]', {
      ms: Date.now() - statusStartedV13,
      authenticated: Boolean(auth?.user?.id)
    });
    const actor = String(auth?.user?.id || '').trim();

    if (!actor) {
      return res.status(401).json({
        ok: false,
        error: 'AUTH_REQUIRED'
      });
    }

    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error: 'PROMOTION_SERVICE_UNAVAILABLE'
      });
    }

    const listingId =
      String(req.params?.listingId || '').trim();

    const operationKey =
      String(req.query?.operationKey || '').trim();

    if (
      !listingId ||
      listingId.length > 160 ||
      !/^listing-promotion:[A-Za-z0-9._:-]{8,192}$/.test(
        operationKey
      )
    ) {
      return res.status(400).json({
        ok: false,
        error: 'PROMOTION_STATUS_REQUEST_INVALID'
      });
    }

    try {
      const { data, error } =
        await supabaseServiceRole
          .from('listing_promotion_orders_v3550')
          .select(
            'listing_id,owner_auth_id,wallet_type,' +
            'service_codes,total_amount,transaction_id,' +
            'promotion_snapshot,created_at'
          )
          .eq('operation_key', operationKey)
          .eq('actor_auth_id', actor)
          .eq('listing_id', listingId)
          .maybeSingle();

      console.log('[AUTODEAR][PROMOTION][STATUS_DB_V13]', {
        ms: Date.now() - statusStartedV13,
        found: Boolean(data),
        dbError: Boolean(error)
      });
      if (error) throw error;

      if (!data) {
        return res.json({
          ok: true,
          status: 'not_found',
          listingId
        });
      }

      return res.json({
        ok: true,
        status: 'completed',
        listingId,
        ownerId: data.owner_auth_id,
        walletType: data.wallet_type,
        services: data.service_codes,
        total: data.total_amount,
        transactionId: data.transaction_id,
        promotion: data.promotion_snapshot,
        createdAt: data.created_at
      });

    } catch (error) {
      console.error(
        '[AUTODEAR][PROMOTION][STATUS_FAILED_V3550D]',
        {
          listingId,
          message: String(error?.message || error)
        }
      );

      return res.status(503).json({
        ok: false,
        error: 'PROMOTION_STATUS_UNAVAILABLE'
      });
    }
  }
);


// AUTODEAR_V3550G_DIRECTOR_PRICING_API
// Директорская запись через проверенную серверную роль.
// Выключена до завершения тестов и обновления клиента.
app.put('/api/director/pricing-config', async (req, res) => {
  try {
    const access = await resolveStaffAccess(req, 'director');

    if (!access.ok) {
      return res.status(access.status || 403).json({
        ok: false,
        error: access.error || 'DIRECTOR_REQUIRED'
      });
    }

    if (true /* AUTODEAR_V3550K_PRICING_HARD_OFF */) {
      return res.status(503).json({
        ok: false,
        error: 'DIRECTOR_PRICING_NOT_ENABLED'
      });
    }

    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error: 'PRICING_SERVICE_UNAVAILABLE'
      });
    }

    const config = req.body?.config;

    const plain = value =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value);

    const positiveInt = (value, min, max) =>
      Number.isSafeInteger(value) &&
      value >= min && value <= max;

    const allowedTop = new Set([
      'freeListingsLimit',
      'categories',
      'promotions',
      'promotionGroups',
      'business',
      'paidFeatures'
    ]);

    if (
      !plain(config) ||
      JSON.stringify(config).length > 60000 ||
      Object.keys(config).some(key => !allowedTop.has(key)) ||
      !positiveInt(config.freeListingsLimit, 0, 1000000000)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'PRICING_CONFIG_INVALID'
      });
    }

    const ruleFields = new Set([
      'price', 'durationDays',
      'oldPrice', 'discountEnabled'
    ]);

    function validRule(rule, paid) {
      if (!plain(rule)) return false;

      if (Object.keys(rule).some(
        key => !ruleFields.has(key)
      )) return false;

      if (!positiveInt(rule.price, paid ? 1 : 0, 10000000))
        return false;

      if (
        rule.durationDays !== undefined &&
        !positiveInt(rule.durationDays, 1, 365)
      ) return false;

      if (
        rule.oldPrice !== undefined &&
        !positiveInt(rule.oldPrice, 0, 10000000)
      ) return false;

      if (
        rule.discountEnabled !== undefined &&
        typeof rule.discountEnabled !== 'boolean'
      ) return false;

      return true;
    }

    function validDomain(domain, paid, maxEntries = 100) {
      return plain(domain) &&
        Object.keys(domain).length <= maxEntries &&
        Object.entries(domain).every(([key, rule]) =>
          /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) &&
          validRule(rule, paid)
        );
    }

    if (
      !validDomain(config.categories, false) ||
      !validDomain(config.promotions, true) ||
      !validDomain(config.business, false) ||
      !validDomain(config.paidFeatures, false)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'PRICING_RULE_INVALID'
      });
    }

    const groupNames = [
      'standard', 'transport', 'commercial'
    ];

    const services = [
      'raise24h', 'highlight7days',
      'vip7days', 'wide7days', 'turbo7days'
    ];

    const groups = config.promotionGroups;

    if (
      !plain(groups) ||
      Object.keys(groups).length !== 3 ||
      groupNames.some(group =>
        !plain(groups[group]) ||
        Object.keys(groups[group]).length !== 5 ||
        services.some(service =>
          !validRule(groups[group][service], true) ||
          !positiveInt(
            groups[group][service]?.durationDays, 1, 365
          )
        )
      )
    ) {
      return res.status(400).json({
        ok: false,
        error: 'PROMOTION_GROUPS_INVALID'
      });
    }

    const { data: existing, error: readError } =
      await supabaseServiceRole
        .from('app_settings')
        .select('value,updated_at')
        .eq('key', 'pricing_config')
        .maybeSingle();

    if (readError || !existing) {
      return res.status(503).json({
        ok: false,
        error: 'PRICING_READ_FAILED'
      });
    }

    // Сохраняем поля старой конфигурации,
    // которых нет в разрешённой схеме.
    const next = {
      ...(plain(existing.value) ? existing.value : {}),
      ...config
    };

    const { data: saved, error: saveError } =
      await supabaseServiceRole
        .from('app_settings')
        .update({
          value: next,
          updated_at: new Date().toISOString()
        })
        .eq('key', 'pricing_config')
        .eq('updated_at', existing.updated_at)
        .select('updated_at')
        .maybeSingle();

    if (saveError) throw saveError;

    if (!saved) {
      return res.status(409).json({
        ok: false,
        error: 'PRICING_CHANGED_RELOAD_REQUIRED'
      });
    }

    console.log('[AUTODEAR][DIRECTOR][PRICING_SAVED_V3550G]', {
      actorId: access.actor.authUserId
    });

    return res.json({
      ok: true,
      updatedAt: saved.updated_at
    });

  } catch (error) {
    console.error('[AUTODEAR][DIRECTOR][PRICING_ERROR_V3550G]', {
      message: error?.message || String(error)
    });

    return res.status(503).json({
      ok: false,
      error: 'PRICING_SAVE_FAILED'
    });
  }
});


// AUTODEAR_VEHICLE_REPORT_WALLET_PURCHASE_V1
// Authenticated personal-wallet purchase.
// Debit and report credit occur atomically inside PostgreSQL.
app.post("/api/vehicle-reports/wallet-purchase", async (req, res) => {
  try {
    const authResult = await resolveAuthenticatedUser(req);
    const userId = String(authResult?.user?.id || "").trim();

    if (!userId) {
      return res.status(401).json({
        ok: false,
        error: "AUTH_REQUIRED",
      });
    }

    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error: "WALLET_SERVICE_NOT_CONFIGURED",
      });
    }

    const productId = String(req.body?.productId || "").trim();
    const operationKey = String(req.body?.operationKey || "").trim();

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(productId) ||
        !uuidPattern.test(operationKey)) {
      return res.status(400).json({
        ok: false,
        error: "INVALID_PURCHASE_REQUEST",
      });
    }

    // Never accept ownerId, walletType, amount or price
    // from the mobile client. The database owns pricing.
    const { data, error } = await supabaseServiceRole.rpc(
      "autodear_purchase_vehicle_report_wallet_v1",
      {
        p_user_id: userId,
        p_product_id: productId,
        p_operation_key: operationKey,
      }
    );

    if (error) {
      console.error(
        "[AUTODEAR][VEHICLE_REPORT][WALLET_PURCHASE_RPC_ERROR]",
        { code: error.code, message: error.message }
      );

      return res.status(503).json({
        ok: false,
        error: "PURCHASE_STATUS_UNCONFIRMED",
        retrySameOperation: true,
      });
    }

    if (data?.error === "INSUFFICIENT_FUNDS") {
      const shortage = Math.max(0, Number(data.shortage || 0));
      return res.status(409).json({
        ok: false,
        error: "INSUFFICIENT_FUNDS",
        balance: Number(data.balance || 0),
        price: Number(data.price || 0),
        shortage,
        minimumTopup: 50,
        suggestedTopup: Math.max(50, shortage),
      });
    }

    if (data?.error === "PRODUCT_NOT_AVAILABLE") {
      return res.status(404).json({
        ok: false,
        error: "PRODUCT_NOT_AVAILABLE",
      });
    }

    if (data?.ok !== true) {
      return res.status(503).json({
        ok: false,
        error: "PURCHASE_STATUS_UNCONFIRMED",
        retrySameOperation: true,
      });
    }

    console.log("[AUTODEAR][VEHICLE_REPORT][WALLET_PURCHASE_OK]", {
      orderId: data.orderId,
      duplicate: data.duplicate === true,
      reportType: data.reportType || null,
    });

    return res.json({
      ...data,
      ok: true,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][VEHICLE_REPORT][WALLET_PURCHASE_FATAL]",
      error?.message || String(error)
    );

    return res.status(503).json({
      ok: false,
      error: "PURCHASE_STATUS_UNCONFIRMED",
      retrySameOperation: true,
    });
  }
});

app.post("/api/wallet/:walletType/:ownerId/charge", async (req, res) => {
  const authResult =
    await resolveAuthenticatedUser(req);

  const authUserId =
    String(
      authResult?.user?.id || ""
    ).trim();

  if (!authUserId) {
    return res.status(401).json({
      ok: false,
      error:
        authResult?.error ||
        "AUTH_REQUIRED",
    });
  }

  if (!supabaseServiceRole) {
    console.error(
      "[AUTODEAR][WALLET][CHARGE_SERVICE_ROLE_MISSING]"
    );

    return res.status(503).json({
      ok: false,
      error:
        "WALLET_SERVICE_NOT_CONFIGURED",
    });
  }

  const ownerId =
    String(
      req.params?.ownerId || ""
    ).trim();

  const walletType =
    String(
      req.params?.walletType || ""
    )
      .trim()
      .toLowerCase();

  const amount =
    Number(
      req.body?.amount
    );

  const title =
    String(
      req.body?.title || ""
    ).trim();

  const transactionType =
    String(
      req.body?.transactionType || ""
    ).trim();

  const operationKey =
    String(
      req.body?.operationKey || ""
    ).trim();

  if (!ownerId) {
    return res.status(400).json({
      ok: false,
      error: "OWNER_ID_REQUIRED",
    });
  }

  if (
    walletType !== "personal" &&
    walletType !== "business"
  ) {
    return res.status(400).json({
      ok: false,
      error: "INVALID_WALLET_TYPE",
    });
  }

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return res.status(400).json({
      ok: false,
      error: "INVALID_AMOUNT",
    });
  }

  if (!title) {
    return res.status(400).json({
      ok: false,
      error: "TITLE_REQUIRED",
    });
  }

  const allowedTransactionTypes =
    new Set([
      "listing_payment",
      "promotion_payment",
      "business_payment",
      "subscription_payment",
      "commission_payment",
    ]);

  if (
    !allowedTransactionTypes.has(
      transactionType
    )
  ) {
    return res.status(400).json({
      ok: false,
      error:
        "INVALID_TRANSACTION_TYPE",
    });
  }

  if (!operationKey) {
    return res.status(400).json({
      ok: false,
      error:
        "OPERATION_KEY_REQUIRED",
    });
  }

  /*
   * Never trust ownerId supplied by the client.
   *
   * The central wallet currently belongs to the
   * authenticated Supabase auth UUID. This prevents
   * a client from charging another user's wallet.
   */
  if (ownerId !== authUserId) {
    console.warn(
      "[AUTODEAR][WALLET][CHARGE_OWNER_MISMATCH]",
      {
        authUserId,
        ownerId,
        walletType,
      }
    );

    return res.status(403).json({
      ok: false,
      error:
        "WALLET_OWNER_FORBIDDEN",
    });
  }

  try {
    const {
      data: chargeResult,
      error: chargeError,
    } =
      await supabaseServiceRole.rpc(
        "autodear_charge_wallet",
        {
          p_owner_id:
            ownerId,
          p_wallet_type:
            walletType,
          p_amount:
            amount,
          p_title:
            title,
          p_transaction_type:
            transactionType,
          p_operation_key:
            operationKey,
        }
      );

    if (chargeError) {
      console.error(
        "[AUTODEAR][WALLET][CHARGE_RPC_ERROR]",
        {
          ownerId,
          walletType,
          transactionType,
          operationKey,
          code:
            chargeError.code || null,
          message:
            chargeError.message || null,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "WALLET_CHARGE_FAILED",
      });
    }

    if (
      chargeResult?.ok === false &&
      chargeResult?.error ===
        "INSUFFICIENT_FUNDS"
    ) {
      return res.status(409).json({
        ok: false,
        error:
          "INSUFFICIENT_FUNDS",
        balance:
          Number(
            chargeResult?.balance || 0
          ),
      });
    }

    if (
      chargeResult?.ok !== true
    ) {
      return res.status(500).json({
        ok: false,
        error:
          chargeResult?.error ||
          "WALLET_CHARGE_INVALID_RESULT",
      });
    }

    console.log(
      "[AUTODEAR][WALLET][CHARGE_OK]",
      {
        ownerId,
        walletType,
        transactionType,
        operationKey,
        duplicate:
          chargeResult?.duplicate === true,
        balance:
          Number(
            chargeResult?.balance || 0
          ),
      }
    );

    return res.json({
      ok: true,
      duplicate:
        chargeResult?.duplicate === true,
      balance:
        Number(
          chargeResult?.balance || 0
        ),
      transactionId:
        chargeResult?.transactionId ||
        null,
    });
  } catch (error) {
    console.error(
      "[AUTODEAR][WALLET][CHARGE_FATAL]",
      error
    );

    return res.status(500).json({
      ok: false,
      error:
        "WALLET_CHARGE_FATAL",
    });
  }
});



app.get("/api/ads/wallet/:ownerId", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(500).json({
        ok: false,
        error: "SUPABASE_NOT_CONFIGURED",
      });
    }

    const user =
      await requireAdsAuthUser(req);

    const ownerId = String(
      req.params?.ownerId || ""
    ).trim();

    if (!ownerId) {
      return res.status(400).json({
        ok: false,
        error: "OWNER_ID_REQUIRED",
      });
    }

    if (
      String(user.id) !== ownerId
    ) {
      return res.status(403).json({
        ok: false,
        error: "ADS_WALLET_FORBIDDEN",
      });
    }

    const {
      data: wallet,
      error: walletError,
    } = await supabase
      .from("ads_wallets")
      .select(
        "owner_id,available_kopecks,reserved_kopecks,spent_kopecks,updated_at"
      )
      .eq("owner_id", ownerId)
      .maybeSingle();

    if (walletError) {
      console.error(
        "[AUTODEAR][ADS][WALLET_GET_ERROR]",
        {
          ownerId,
          code: walletError.code,
          message: walletError.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error: "ADS_WALLET_GET_ERROR",
      });
    }

    const {
      data: transactions,
      error: transactionsError,
    } = await supabase
      .from("ads_wallet_transactions")
      .select(
        "id,operation_key,owner_id,type,status,amount_kopecks,campaign_id,placement_id,event_id,external_payment_id,description,created_at,confirmed_at"
      )
      .eq("owner_id", ownerId)
      .order("created_at", {
        ascending: false,
      })
      .limit(100);

    if (transactionsError) {
      console.error(
        "[AUTODEAR][ADS][WALLET_TRANSACTIONS_GET_ERROR]",
        {
          ownerId,
          code: transactionsError.code,
          message:
            transactionsError.message,
        }
      );

      return res.status(500).json({
        ok: false,
        error:
          "ADS_WALLET_TRANSACTIONS_GET_ERROR",
      });
    }

    const staffRole =
      getAdsStaffRole(user);

    const advertiserActivated =
      Boolean(staffRole) ||
      await getAdsAdvertiserActivation(
        ownerId
      );

    const result = {
      advertiserActivated,

      wallet: {
        ownerId,

        availableKopecks:
          Number(
            wallet?.available_kopecks || 0
          ),

        reservedKopecks:
          Number(
            wallet?.reserved_kopecks || 0
          ),

        spentKopecks:
          Number(
            wallet?.spent_kopecks || 0
          ),

        updatedAt:
          wallet?.updated_at ||
          new Date().toISOString(),
      },

      transactions:
        (transactions || []).map(
          (item) => ({
            id: item.id,

            operationKey:
              item.operation_key,

            ownerId:
              item.owner_id,

            type:
              item.type,

            status:
              item.status,

            amountKopecks:
              Number(
                item.amount_kopecks || 0
              ),

            campaignId:
              item.campaign_id || undefined,

            placementId:
              item.placement_id || undefined,

            eventId:
              item.event_id || undefined,

            externalPaymentId:
              item.external_payment_id ||
              undefined,

            description:
              item.description,

            createdAt:
              item.created_at,

            confirmedAt:
              item.confirmed_at ||
              undefined,
          })
        ),
    };

    console.log(
      "[AUTODEAR][ADS][WALLET_GET_OK]",
      {
        ownerId,
        availableKopecks:
          result.wallet.availableKopecks,
        transactions:
          result.transactions.length,
      }
    );

    return res.json({
      ok: true,
      ...result,
    });
  } catch (error) {
    const status =
      Number(
        error?.statusCode || 500
      );

    console.error(
      "[AUTODEAR][ADS][WALLET_GET_FATAL]",
      error
    );

    return res.status(status).json({
      ok: false,
      error:
        error?.message ||
        "ADS_WALLET_GET_FATAL",
    });
  }
});





// ============================================================
// AUTODEAR ADS — SERVER CAMPAIGNS
//
// Supabase is the source of truth.
// Browser and mobile app use the same authenticated owner.
// AsyncStorage may remain only as a mobile cache.
// ============================================================




// ============================================================
// AUTODEAR — BUSINESS LISTING BILLING / DIRECTOR SETTINGS
//
// IMPORTANT:
// - separate from Business PRO / MAX;
// - billing is attached to stations.id;
// - client never writes billing tables directly;
// - no charge / renewal / broadcast runs here;
// - LIVE mode is deliberately blocked until the complete
//   server billing engine is ready.
// ============================================================


async function requireBusinessListingBillingDirectorUser(
  req
) {
  const staff =
    await requireAdsStaffUser(
      req
    );

  /*
   * Финансовые настройки размещения:
   * директор + разработчик.
   *
   * Admin занимается модерацией, но не должен
   * менять коммерческую модель приложения.
   */
  if (
    ![
      "director",
      "developer",
    ].includes(
      String(
        staff?.role || ""
      )
    )
  ) {
    const error =
      new Error(
        "BUSINESS_LISTING_BILLING_DIRECTOR_REQUIRED"
      );

    error.statusCode =
      403;

    throw error;
  }

  return staff;
}


function businessListingBillingSchemaMissing(
  error
) {
  const code =
    String(
      error?.code || ""
    ).trim();

  const message =
    String(
      error?.message || ""
    )
      .trim()
      .toLowerCase();

  return (
    code ===
      "42P01" ||
    code ===
      "PGRST205" ||
    (
      message.includes(
        "business_listing_billing_"
      ) &&
      (
        message.includes(
          "does not exist"
        ) ||
        message.includes(
          "could not find the table"
        )
      )
    )
  );
}


function normalizeBusinessListingBillingInteger(
  value,
  {
    min = 0,
    max =
      Number.MAX_SAFE_INTEGER,
  } = {}
) {
  const number =
    Number(
      value
    );

  if (
    !Number.isFinite(
      number
    )
  ) {
    return null;
  }

  const integer =
    Math.round(
      number
    );

  if (
    integer < min ||
    integer > max
  ) {
    return null;
  }

  return integer;
}


function normalizeBusinessListingBillingPercent(
  value
) {
  const number =
    Number(
      value
    );

  if (
    !Number.isFinite(
      number
    ) ||
    number < 0 ||
    number > 100
  ) {
    return null;
  }

  return Math.round(
    number * 100
  ) / 100;
}


function normalizeBusinessListingBillingReminderDays(
  value
) {
  if (
    !Array.isArray(
      value
    )
  ) {
    return null;
  }

  const days =
    [
      ...new Set(
        value
          .map(
            (item) =>
              normalizeBusinessListingBillingInteger(
                item,
                {
                  min: 0,
                  max: 365,
                }
              )
          )
          .filter(
            (item) =>
              item !== null
          )
      ),
    ]
      .sort(
        (a, b) =>
          b - a
      );

  if (
    !days.length ||
    days.length > 20
  ) {
    return null;
  }

  return days;
}


function normalizeBusinessListingBillingText(
  value,
  maxLength = 4000
) {
  const raw =
    String(
      value ?? ""
    ).trim();

  if (
    !raw ||
    raw.length >
      maxLength
  ) {
    return null;
  }

  return raw;
}


function mapBusinessListingBillingSettings(
  row
) {
  if (!row) {
    return null;
  }

  return {
    id:
      row.id,

    billingMode:
      row.billing_mode,

    billingStartsAt:
      row.billing_starts_at ||
      null,

    monthlyPriceKopecks:
      Number(
        row.monthly_price_kopecks ||
        0
      ),

    claimFreeDays:
      Number(
        row.claim_free_days ||
        0
      ),

    graceDays:
      Number(
        row.grace_days ||
        0
      ),

    reminderDays:
      Array.isArray(
        row.reminder_days
      )
        ? row.reminder_days
            .map(Number)
            .filter(
              Number.isFinite
            )
        : [],

    templates: {
      transition: {
        title:
          row.transition_notice_title ||
          "",

        body:
          row.transition_notice_body ||
          "",
      },

      renewalReminder: {
        title:
          row.renewal_reminder_title ||
          "",

        body:
          row.renewal_reminder_body ||
          "",
      },

      lowBalance: {
        title:
          row.low_balance_title ||
          "",

        body:
          row.low_balance_body ||
          "",
      },

      renewalSuccess: {
        title:
          row.renewal_success_title ||
          "",

        body:
          row.renewal_success_body ||
          "",
      },

      renewalFailed: {
        title:
          row.renewal_failed_title ||
          "",

        body:
          row.renewal_failed_body ||
          "",
      },

      suspended: {
        title:
          row.suspended_title ||
          "",

        body:
          row.suspended_body ||
          "",
      },
    },

    updatedAt:
      row.updated_at ||
      null,

    updatedByUserId:
      row.updated_by_user_id ||
      null,
  };
}


function mapBusinessListingBillingPlan(
  row
) {
  return {
    id:
      row.id,

    months:
      Number(
        row.months ||
        0
      ),

    discountPercent:
      Number(
        row.discount_percent ||
        0
      ),

    isEnabled:
      row.is_enabled !==
      false,

    sortOrder:
      Number(
        row.sort_order ||
        0
      ),

    createdAt:
      row.created_at ||
      null,

    updatedAt:
      row.updated_at ||
      null,
  };
}


/*
 * Director billing settings.
 *
 * Read only.
 * Does not start billing.
 */
app.get(
  "/api/director/business-listing-billing/settings",
  async (req, res) => {
    const billingPerfStartedAt =
      Date.now();

    try {
      console.log(
        "[AUTODEAR][BILLING_PERF][REQUEST_START]",
        {
          at:
            billingPerfStartedAt,
        }
      );

      if (
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
        });
      }

      const authStartedAt =
        Date.now();

      await requireBusinessListingBillingDirectorUser(
        req
      );

      console.log(
        "[AUTODEAR][BILLING_PERF][AUTH_DONE]",
        {
          ms:
            Date.now() -
            authStartedAt,

          totalMs:
            Date.now() -
            billingPerfStartedAt,
        }
      );

      const queriesStartedAt =
        Date.now();

      const [
        settingsResult,
        plansResult,
      ] =
        await Promise.all([
          supabaseServiceRole
            .from(
              "business_listing_billing_settings"
            )
            .select("*")
            .eq(
              "id",
              "global"
            )
            .maybeSingle(),

          supabaseServiceRole
            .from(
              "business_listing_billing_plans"
            )
            .select("*")
            .order(
              "sort_order",
              {
                ascending:
                  true,
              }
            ),
        ]);

      console.log(
        "[AUTODEAR][BILLING_PERF][QUERIES_DONE]",
        {
          ms:
            Date.now() -
            queriesStartedAt,

          totalMs:
            Date.now() -
            billingPerfStartedAt,

          settingsError:
            settingsResult.error
              ?.code ||
            null,

          plansError:
            plansResult.error
              ?.code ||
            null,
        }
      );

      if (
        settingsResult.error ||
        plansResult.error
      ) {
        const error =
          settingsResult.error ||
          plansResult.error;

        if (
          businessListingBillingSchemaMissing(
            error
          )
        ) {
          return res.status(503).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_SCHEMA_NOT_READY",
            message:
              "Схема платного размещения ещё не применена.",
          });
        }

        console.error(
          "[AUTODEAR][BUSINESS_LISTING_BILLING][SETTINGS_GET_ERROR]",
          error
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_SETTINGS_GET_FAILED",
        });
      }

      if (
        !settingsResult.data
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_SETTINGS_MISSING",
        });
      }

      console.log(
        "[AUTODEAR][BILLING_PERF][RESPONSE_READY]",
        {
          totalMs:
            Date.now() -
            billingPerfStartedAt,
        }
      );

      return res.json({
        ok: true,

        settings:
          mapBusinessListingBillingSettings(
            settingsResult.data
          ),

        plans:
          (
            plansResult.data ||
            []
          ).map(
            mapBusinessListingBillingPlan
          ),

        /*
         * Пока это false, backend не имеет
         * права запускать реальные списания.
         */
        liveBillingReady:
          false,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_LISTING_BILLING][SETTINGS_GET_FATAL]",
        {
          status,
          message:
            error?.message ||
            String(
              error
            ),
        }
      );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_LISTING_BILLING_SETTINGS_GET_FATAL",
        });
    }
  }
);


/*
 * Update commercial settings and message templates.
 *
 * IMPORTANT:
 * billing_mode is NOT accepted here.
 */
app.patch(
  "/api/director/business-listing-billing/settings",
  async (req, res) => {
    try {
      if (
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
        });
      }

      const {
        user,
      } =
        await requireBusinessListingBillingDirectorUser(
          req
        );

      const body =
        req.body &&
        typeof req.body ===
          "object" &&
        !Array.isArray(
          req.body
        )
          ? req.body
          : {};

      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "billingMode"
          ) ||
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "billing_mode"
          )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_MODE_REQUIRES_EXPLICIT_ACTION",
          message:
            "Режим тарификации меняется отдельным подтверждаемым действием.",
        });
      }

      const update = {
        updated_at:
          new Date()
            .toISOString(),

        updated_by_user_id:
          user.id,
      };


      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "monthlyPriceKopecks"
          )
      ) {
        const value =
          normalizeBusinessListingBillingInteger(
            body.monthlyPriceKopecks,
            {
              min: 0,
              max:
                1000000000,
            }
          );

        if (
          value ===
          null
        ) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_PRICE_INVALID",
          });
        }

        update.monthly_price_kopecks =
          value;
      }


      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "claimFreeDays"
          )
      ) {
        const value =
          normalizeBusinessListingBillingInteger(
            body.claimFreeDays,
            {
              min: 0,
              max: 3650,
            }
          );

        if (
          value ===
          null
        ) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_FREE_DAYS_INVALID",
          });
        }

        update.claim_free_days =
          value;
      }


      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "graceDays"
          )
      ) {
        const value =
          normalizeBusinessListingBillingInteger(
            body.graceDays,
            {
              min: 0,
              max: 365,
            }
          );

        if (
          value ===
          null
        ) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_GRACE_DAYS_INVALID",
          });
        }

        update.grace_days =
          value;
      }


      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "reminderDays"
          )
      ) {
        const value =
          normalizeBusinessListingBillingReminderDays(
            body.reminderDays
          );

        if (!value) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_REMINDER_DAYS_INVALID",
          });
        }

        update.reminder_days =
          value;
      }


      const templateMap = [
        [
          "transitionTitle",
          "transition_notice_title",
          160,
        ],
        [
          "transitionBody",
          "transition_notice_body",
          4000,
        ],
        [
          "renewalReminderTitle",
          "renewal_reminder_title",
          160,
        ],
        [
          "renewalReminderBody",
          "renewal_reminder_body",
          4000,
        ],
        [
          "lowBalanceTitle",
          "low_balance_title",
          160,
        ],
        [
          "lowBalanceBody",
          "low_balance_body",
          4000,
        ],
        [
          "renewalSuccessTitle",
          "renewal_success_title",
          160,
        ],
        [
          "renewalSuccessBody",
          "renewal_success_body",
          4000,
        ],
        [
          "renewalFailedTitle",
          "renewal_failed_title",
          160,
        ],
        [
          "renewalFailedBody",
          "renewal_failed_body",
          4000,
        ],
        [
          "suspendedTitle",
          "suspended_title",
          160,
        ],
        [
          "suspendedBody",
          "suspended_body",
          4000,
        ],
      ];

      for (
        const [
          inputKey,
          dbKey,
          maxLength,
        ] of templateMap
      ) {
        if (
          !Object.prototype
            .hasOwnProperty
            .call(
              body,
              inputKey
            )
        ) {
          continue;
        }

        const value =
          normalizeBusinessListingBillingText(
            body[
              inputKey
            ],
            maxLength
          );

        if (!value) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_TEMPLATE_INVALID",
            field:
              inputKey,
          });
        }

        update[
          dbKey
        ] =
          value;
      }


      if (
        Object.keys(
          update
        ).length ===
        2
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_NO_CHANGES",
        });
      }


      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "business_listing_billing_settings"
          )
          .update(
            update
          )
          .eq(
            "id",
            "global"
          )
          .select("*")
          .single();

      if (error) {
        if (
          businessListingBillingSchemaMissing(
            error
          )
        ) {
          return res.status(503).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_SCHEMA_NOT_READY",
          });
        }

        console.error(
          "[AUTODEAR][BUSINESS_LISTING_BILLING][SETTINGS_UPDATE_ERROR]",
          error
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_SETTINGS_UPDATE_FAILED",
        });
      }

      console.log(
        "[AUTODEAR][BUSINESS_LISTING_BILLING][SETTINGS_UPDATE_OK]",
        {
          userId:
            user.id,

          monthlyPriceKopecks:
            data.monthly_price_kopecks,

          claimFreeDays:
            data.claim_free_days,

          graceDays:
            data.grace_days,
        }
      );

      return res.json({
        ok: true,

        settings:
          mapBusinessListingBillingSettings(
            data
          ),
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_LISTING_BILLING][SETTINGS_UPDATE_FATAL]",
        {
          status,
          message:
            error?.message ||
            String(
              error
            ),
        }
      );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_LISTING_BILLING_SETTINGS_UPDATE_FATAL",
        });
    }
  }
);


/*
 * Change one billing period.
 *
 * months cannot be changed after creation.
 */
app.patch(
  "/api/director/business-listing-billing/plans/:planId",
  async (req, res) => {
    try {
      if (
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
        });
      }

      await requireBusinessListingBillingDirectorUser(
        req
      );

      const planId =
        String(
          req.params
            ?.planId ||
          ""
        ).trim();

      if (!planId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_PLAN_ID_REQUIRED",
        });
      }

      const body =
        req.body &&
        typeof req.body ===
          "object" &&
        !Array.isArray(
          req.body
        )
          ? req.body
          : {};

      const update = {
        updated_at:
          new Date()
            .toISOString(),
      };


      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "discountPercent"
          )
      ) {
        const value =
          normalizeBusinessListingBillingPercent(
            body.discountPercent
          );

        if (
          value ===
          null
        ) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_DISCOUNT_INVALID",
          });
        }

        update.discount_percent =
          value;
      }


      if (
        Object.prototype
          .hasOwnProperty
          .call(
            body,
            "isEnabled"
          )
      ) {
        if (
          typeof body.isEnabled !==
          "boolean"
        ) {
          return res.status(400).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_PLAN_ENABLED_INVALID",
          });
        }

        update.is_enabled =
          body.isEnabled;
      }


      if (
        Object.keys(
          update
        ).length ===
        1
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_NO_CHANGES",
        });
      }


      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "business_listing_billing_plans"
          )
          .update(
            update
          )
          .eq(
            "id",
            planId
          )
          .select("*")
          .maybeSingle();

      if (error) {
        if (
          businessListingBillingSchemaMissing(
            error
          )
        ) {
          return res.status(503).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_SCHEMA_NOT_READY",
          });
        }

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_PLAN_UPDATE_FAILED",
        });
      }

      if (!data) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_PLAN_NOT_FOUND",
        });
      }

      return res.json({
        ok: true,

        plan:
          mapBusinessListingBillingPlan(
            data
          ),
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_LISTING_BILLING_PLAN_UPDATE_FATAL",
        });
    }
  }
);


/*
 * Schedule a future transition.
 *
 * This does NOT send notifications and does NOT charge money.
 */
app.post(
  "/api/director/business-listing-billing/schedule",
  async (req, res) => {
    try {
      if (
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
        });
      }

      const {
        user,
      } =
        await requireBusinessListingBillingDirectorUser(
          req
        );

      const body =
        req.body &&
        typeof req.body ===
          "object" &&
        !Array.isArray(
          req.body
        )
          ? req.body
          : {};

      if (
        String(
          body.confirmation ||
          ""
        ).trim() !==
        "ЗАПЛАНИРОВАТЬ"
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_SCHEDULE_CONFIRMATION_REQUIRED",
        });
      }

      const startsAt =
        new Date(
          String(
            body.billingStartsAt ||
            ""
          )
        );

      if (
        Number.isNaN(
          startsAt.getTime()
        ) ||
        startsAt.getTime() <=
          Date.now()
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_START_DATE_INVALID",
          message:
            "Дата запуска должна быть в будущем.",
        });
      }

      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "business_listing_billing_settings"
          )
          .update({
            billing_mode:
              "scheduled",

            billing_starts_at:
              startsAt
                .toISOString(),

            updated_by_user_id:
              user.id,

            updated_at:
              new Date()
                .toISOString(),
          })
          .eq(
            "id",
            "global"
          )
          .select("*")
          .single();

      if (error) {
        if (
          businessListingBillingSchemaMissing(
            error
          )
        ) {
          return res.status(503).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_SCHEMA_NOT_READY",
          });
        }

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_SCHEDULE_FAILED",
        });
      }

      console.log(
        "[AUTODEAR][BUSINESS_LISTING_BILLING][SCHEDULED]",
        {
          userId:
            user.id,

          billingStartsAt:
            data.billing_starts_at,
        }
      );

      return res.json({
        ok: true,

        settings:
          mapBusinessListingBillingSettings(
            data
          ),

        notificationsSent:
          false,

        chargesStarted:
          false,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_LISTING_BILLING_SCHEDULE_FATAL",
        });
    }
  }
);


/*
 * Explicitly return billing to OFF.
 *
 * This does not refund past payments and does not
 * delete subscription history.
 */
app.post(
  "/api/director/business-listing-billing/off",
  async (req, res) => {
    try {
      if (
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
        });
      }

      const {
        user,
      } =
        await requireBusinessListingBillingDirectorUser(
          req
        );

      const body =
        req.body &&
        typeof req.body ===
          "object" &&
        !Array.isArray(
          req.body
        )
          ? req.body
          : {};

      if (
        String(
          body.confirmation ||
          ""
        ).trim() !==
        "ВЫКЛЮЧИТЬ"
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_OFF_CONFIRMATION_REQUIRED",
        });
      }

      const {
        data,
        error,
      } =
        await supabaseServiceRole
          .from(
            "business_listing_billing_settings"
          )
          .update({
            billing_mode:
              "off",

            billing_starts_at:
              null,

            updated_by_user_id:
              user.id,

            updated_at:
              new Date()
                .toISOString(),
          })
          .eq(
            "id",
            "global"
          )
          .select("*")
          .single();

      if (error) {
        if (
          businessListingBillingSchemaMissing(
            error
          )
        ) {
          return res.status(503).json({
            ok: false,
            error:
              "BUSINESS_LISTING_BILLING_SCHEMA_NOT_READY",
          });
        }

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_BILLING_OFF_FAILED",
        });
      }

      console.log(
        "[AUTODEAR][BUSINESS_LISTING_BILLING][OFF]",
        {
          userId:
            user.id,
        }
      );

      return res.json({
        ok: true,

        settings:
          mapBusinessListingBillingSettings(
            data
          ),
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_LISTING_BILLING_OFF_FATAL",
        });
    }
  }
);


/*
 * Deliberate hard stop.
 *
 * Even a director cannot switch LIVE until the
 * payment scheduler, notification chain and visibility
 * gate are implemented and tested.
 */
app.post(
  "/api/director/business-listing-billing/live",
  async (req, res) => {
    try {
      await requireBusinessListingBillingDirectorUser(
        req
      );

      return res.status(409).json({
        ok: false,

        error:
          "BUSINESS_LISTING_BILLING_LIVE_NOT_READY",

        message:
          "Платное размещение ещё не готово к включению. Настройки можно подготовить заранее, но реальные списания пока заблокированы.",
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_LISTING_BILLING_LIVE_FATAL",
        });
    }
  }
);


/*
 * ============================================================
 * AUTODEAR — BUSINESS LISTING CLAIM FOUNDATION
 * ============================================================
 *
 * Business account and business listing are separate concepts.
 *
 * A staff-created listing:
 *   owner_id = NULL
 *   created_source = autodear_staff
 *   ownership_status = unclaimed
 *
 * created_by_user_id records the operator only.
 * It never grants business ownership.
 */

const BUSINESS_LISTING_CLAIM_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";


function normalizeBusinessListingClaimCode(
  value
) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}


function createBusinessListingClaimCode() {
  const randomPart = (length) => {
    let result = "";

    for (let index = 0; index < length; index += 1) {
      const position =
        crypto.randomInt(
          0,
          BUSINESS_LISTING_CLAIM_ALPHABET.length
        );

      result +=
        BUSINESS_LISTING_CLAIM_ALPHABET[
          position
        ];
    }

    return result;
  };

  return `AD-${randomPart(4)}-${randomPart(4)}`;
}


function digestBusinessListingClaimCode(
  value
) {
  const normalized =
    normalizeBusinessListingClaimCode(
      value
    );

  if (!normalized) {
    return "";
  }

  /*
   * The claim code has limited entropy, therefore a keyed
   * digest is preferable to a plain SHA-256 hash.
   *
   * Render must provide BUSINESS_LISTING_CLAIM_SECRET.
   */
  const secret =
    String(
      process.env
        .BUSINESS_LISTING_CLAIM_SECRET ||
        ""
    ).trim();

  if (!secret) {
    const error =
      new Error(
        "BUSINESS_LISTING_CLAIM_SECRET_NOT_CONFIGURED"
      );

    error.statusCode = 500;
    throw error;
  }

  return crypto
    .createHmac(
      "sha256",
      secret
    )
    .update(normalized)
    .digest("hex");
}


function getBusinessListingClaimCodeHint(
  value
) {
  const normalized =
    normalizeBusinessListingClaimCode(
      value
    );

  const suffix =
    normalized.slice(-4);

  return suffix
    ? `****-${suffix}`
    : null;
}


async function requireBusinessDirectoryStaffUser(
  req
) {
  /*
   * Business Directory staff access reuses the existing,
   * server-authoritative AUTODEAR staff authentication.
   *
   * Do not create a second role lookup here and never trust
   * a role supplied by the app/browser.
   */
  const staff =
    await requireAdsStaffUser(req);

  return {
    user:
      staff.user,

    role:
      staff.role,
  };
}

function normalizeBusinessListingPhone(
  value
) {
  const digits =
    String(value || "")
      .replace(/\D/g, "");

  if (!digits) {
    return "";
  }

  if (
    digits.length === 11 &&
    digits.startsWith("8")
  ) {
    return `7${digits.slice(1)}`;
  }

  return digits;
}

function normalizeBusinessListingText(
  value
) {
  return String(
    value || ""
  )
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(
      /[^a-zа-я0-9]+/gi,
      " "
    )
    .replace(
      /\s+/g,
      " "
    )
    .trim();
}


function normalizeBusinessListingAddress(
  value
) {
  return normalizeBusinessListingText(
    value
  )
    .replace(
      /\bулица\b/g,
      "ул"
    )
    .replace(
      /\bпроспект\b/g,
      "пр"
    )
    .replace(
      /\bпереулок\b/g,
      "пер"
    )
    .replace(
      /\bдом\b/g,
      "д"
    )
    .replace(
      /\s+/g,
      ""
    );
}


function scoreBusinessListingCandidate(
  row,
  input
) {
  let score = 0;

  const reasons = [];

  const wantedPhone =
    normalizeBusinessListingPhone(
      input?.phone
    );

  const rowPhone =
    normalizeBusinessListingPhone(
      row?.phone
    );

  if (
    wantedPhone &&
    rowPhone &&
    wantedPhone === rowPhone
  ) {
    score += 25;
    reasons.push(
      "Совпадает телефон"
    );
  }


  const wantedAddress =
    normalizeBusinessListingAddress(
      input?.address
    );

  const rowAddress =
    normalizeBusinessListingAddress(
      row?.address
    );

  if (
    wantedAddress &&
    rowAddress &&
    wantedAddress === rowAddress
  ) {
    score += 35;
    reasons.push(
      "Совпадает адрес"
    );
  }


  const wantedCity =
    normalizeBusinessListingText(
      input?.city
    );

  const rowCity =
    normalizeBusinessListingText(
      row?.city
    );

  if (
    wantedCity &&
    rowCity &&
    wantedCity === rowCity
  ) {
    score += 5;
    reasons.push(
      "Совпадает город"
    );
  }


  const wantedName =
    normalizeBusinessListingText(
      input?.name
    );

  const rowName =
    normalizeBusinessListingText(
      row?.name
    );

  if (
    wantedName &&
    rowName
  ) {
    if (
      wantedName === rowName
    ) {
      score += 30;
      reasons.push(
        "Совпадает название"
      );
    } else if (
      Math.min(
        wantedName.length,
        rowName.length
      ) >= 5 &&
      (
        wantedName.includes(
          rowName
        ) ||
        rowName.includes(
          wantedName
        )
      )
    ) {
      score += 20;
      reasons.push(
        "Похожее название"
      );
    }
  }



  /*
   * STAFF_DUPLICATE_CONTEXT_V1
   * Address or phone alone does not prove duplication.
   */
  const sameName =
    Boolean(wantedName && rowName) &&
    wantedName === rowName;

  const similarName =
    Boolean(wantedName && rowName) &&
    (
      sameName ||
      (
        Math.min(wantedName.length, rowName.length) >= 5 &&
        (
          wantedName.includes(rowName) ||
          rowName.includes(wantedName)
        )
      )
    );

  const sameAddress =
    Boolean(wantedAddress && rowAddress) &&
    wantedAddress === rowAddress;

  const samePhone =
    Boolean(wantedPhone && rowPhone) &&
    wantedPhone === rowPhone;

  const cityCompatible =
    !wantedCity ||
    !rowCity ||
    wantedCity === rowCity;

  const blockingDuplicate =
    cityCompatible &&
    (
      (sameName && sameAddress) ||
      (similarName && sameAddress && samePhone)
    );

  return {
    id:
      row?.id || null,

    ownerId:
      row?.owner_id || null,

    name:
      row?.name || null,

    address:
      row?.address || null,

    city:
      row?.city || null,

    phone:
      row?.phone || null,

    /*
     * STATIONS_PHOTO_URL_CANONICAL_V1
     * Remote stations schema uses photo_url.
     */
    photoUrl:
      row?.photo_url ||
      null,

    businessType:
      row?.business_type ||
      null,

    ownershipStatus:
      row?.ownership_status ||
      null,

    createdSource:
      row?.created_source ||
      null,

    blockingDuplicate,

    matchScore:
      score,

    matchReason:
      reasons.join(" · ") ||
      null,
  };
}


async function findBusinessListingDuplicateCandidates(
  input,
  options = {}
) {
  if (!supabase) {
    throw new Error(
      "SUPABASE_NOT_CONFIGURED"
    );
  }

  let query =
    supabase
      .from("stations")
      .select(
        [
          "id",
          "owner_id",
          "name",
          "address",
          "city",
          "phone",
          "photo_url",
          "business_type",
          "ownership_status",
          "created_source",
        ].join(",")
      );

  if (
    options?.unclaimedOnly ===
    true
  ) {
    query =
      query
        .is(
          "owner_id",
          null
        )
        .eq(
          "created_source",
          "autodear_staff"
        )
        .eq(
          "ownership_status",
          "unclaimed"
        );
  }

  const {
    data: rows,
    error,
  } =
    await query.limit(
      300
    );

  if (error) {
    console.error(
      "[AUTODEAR][BUSINESS_DIRECTORY][DUPLICATE_LOOKUP_ERROR]",
      {
        code:
          error.code ||
          null,

        message:
          error.message ||
          null,
      }
    );

    throw new Error(
      "BUSINESS_LISTING_DUPLICATE_LOOKUP_FAILED"
    );
  }

  return (
    Array.isArray(rows)
      ? rows
      : []
  )
    .map(
      (row) =>
        scoreBusinessListingCandidate(
          row,
          input
        )
    )
    .filter(
      (item) =>
        Number(
          item.matchScore ||
          0
        ) >= 50
    )
    .sort(
      (a, b) =>
        Number(
          b.matchScore ||
          0
        ) -
        Number(
          a.matchScore ||
          0
        )
    );
}


function normalizeBusinessListingPhotoUrl(
  value
) {
  const raw =
    String(
      value || ""
    ).trim();

  if (!raw) {
    return "";
  }

  try {
    const parsed =
      new URL(
        raw
      );

    if (
      parsed.protocol !==
      "https:"
    ) {
      return null;
    }

    if (
      !parsed.pathname.includes(
        "/storage/v1/object/public/business-photos/"
      )
    ) {
      return null;
    }

    const configuredSupabaseUrl =
      String(
        process.env
          .SUPABASE_URL ||
        ""
      ).trim();

    if (
      configuredSupabaseUrl
    ) {
      const configuredHost =
        new URL(
          configuredSupabaseUrl
        ).hostname;

      if (
        parsed.hostname !==
        configuredHost
      ) {
        return null;
      }
    }

    return raw;
  } catch {
    return null;
  }
}



/*
 * STAFF_CREATE_DIAGNOSTICS_V1
 *
 * TEMPORARY release diagnostic.
 *
 * Stores only technical stage/timing information.
 * No business form payload, phone, address or photo is stored.
 */
let latestStaffBusinessListingCreateDiagnostic =
  null;

// AUTODEAR_STAFF_DIAGNOSTIC_HISTORY_V3560E
// Only technical metadata. No tokens, addresses, phones or photos.
const staffCreateDiagnosticsV3560E = new Map();
const STAFF_CREATE_DIAG_LIMIT_V3560E = 30;

function getStaffCreateDiagnosticV3560E(requestId) {
  return staffCreateDiagnosticsV3560E.get(requestId) || null;
}



function markStaffBusinessListingCreateDiagnostic(
  requestId,
  startedAt,
  stage,
  extra = {}
) {
  const now =
    Date.now();

  const previousV3560E =
    getStaffCreateDiagnosticV3560E(requestId);

  latestStaffBusinessListingCreateDiagnostic = {
    ...(previousV3560E || {}),
    requestId,
    stage,

    startedAt:
      new Date(
        startedAt
      ).toISOString(),

    updatedAt:
      new Date(
        now
      ).toISOString(),

    elapsedMs:
      now -
      startedAt,

    ...extra,
  };

  staffCreateDiagnosticsV3560E.delete(requestId);
  staffCreateDiagnosticsV3560E.set(
    requestId,
    { ...latestStaffBusinessListingCreateDiagnostic }
  );

  while (
    staffCreateDiagnosticsV3560E.size >
    STAFF_CREATE_DIAG_LIMIT_V3560E
  ) {
    const oldest = staffCreateDiagnosticsV3560E.keys().next().value;
    if (oldest === undefined) break;
    staffCreateDiagnosticsV3560E.delete(oldest);
  }

  console.log(
    "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_CREATE_DIAG]",
    latestStaffBusinessListingCreateDiagnostic
  );
}




/*
 * PHOTO_BINARY_DEBUG_TEMP_V1
 *
 * ВРЕМЕННЫЙ диагностический endpoint.
 *
 * Никакого Supabase Auth.
 * Никакого Storage.
 * Никакого создания объявления.
 *
 * Только проверяем:
 * Android/HTTP -> Express -> binary body.
 *
 * После успешного теста endpoint удалить.
 */
app.post(
  "/api/debug/photo-binary",
  express.raw({
    type: [
      "image/jpeg",
      "image/png",
      "image/webp",
      "application/octet-stream",
    ],
    limit: "8mb",
  }),
  async (req, res) => {
    const startedAt =
      Date.now();

    try {
      const diagnosticHeader =
        String(
          req.headers?.[
            "x-autodear-diagnostic"
          ] || ""
        ).trim();

      if (
        diagnosticHeader !==
        "PHOTO-BINARY-TEST-20261009"
      ) {
        return res.status(404).json({
          ok: false,
          error:
            "NOT_FOUND",
        });
      }

      const body =
        Buffer.isBuffer(
          req.body
        )
          ? req.body
          : null;

      const bytes =
        body?.length || 0;

      console.log(
        "[AUTODEAR][PHOTO_BINARY_DEBUG][BEGIN]",
        JSON.stringify({
          contentType:
            req.headers?.[
              "content-type"
            ] || null,

          contentLength:
            req.headers?.[
              "content-length"
            ] || null,

          bytes,
        })
      );

      console.log(
        "[AUTODEAR][PHOTO_BINARY_DEBUG][RESULT]",
        JSON.stringify({
          ok:
            bytes > 0,

          bytes,

          contentType:
            req.headers?.[
              "content-type"
            ] || null,

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      return res.status(200).json({
        ok:
          bytes > 0,

        bytes,

        contentType:
          req.headers?.[
            "content-type"
          ] || null,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][PHOTO_BINARY_DEBUG][FATAL]",
        JSON.stringify({
          message:
            error?.message ||
            String(error),

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      return res.status(500).json({
        ok: false,
        error:
          "PHOTO_BINARY_DEBUG_FAILED",
      });
    }
  }
);



/*
 * PHOTO_BASE64_DEBUG_TEMP_V1
 *
 * ВРЕМЕННЫЙ диагностический endpoint.
 *
 * Никакого Supabase Auth.
 * Никакого Storage.
 * Никакого создания объявления.
 *
 * Проверяем только:
 * Android -> обычный JSON -> Express -> Base64 -> Buffer.
 *
 * После успешного теста endpoint удалить.
 */
app.post(
  "/api/debug/photo-base64",
  async (req, res) => {
    const startedAt =
      Date.now();

    try {
      const diagnosticHeader =
        String(
          req.headers?.[
            "x-autodear-diagnostic"
          ] || ""
        ).trim();

      if (
        diagnosticHeader !==
        "PHOTO-BASE64-TEST-20261009"
      ) {
        return res.status(404).json({
          ok: false,
          error:
            "NOT_FOUND",
        });
      }

      const base64 =
        String(
          req.body?.base64 || ""
        ).trim();

      const contentType =
        String(
          req.body?.contentType ||
            ""
        ).trim();

      if (!base64) {
        return res.status(400).json({
          ok: false,
          error:
            "BASE64_REQUIRED",
        });
      }

      const buffer =
        Buffer.from(
          base64,
          "base64"
        );

      const bytes =
        buffer.length;

      console.log(
        "[AUTODEAR][PHOTO_BASE64_DEBUG][BEGIN]",
        JSON.stringify({
          contentType:
            contentType ||
            null,

          base64Length:
            base64.length,

          bytes,
        })
      );

      console.log(
        "[AUTODEAR][PHOTO_BASE64_DEBUG][RESULT]",
        JSON.stringify({
          ok:
            bytes > 0,

          contentType:
            contentType ||
            null,

          base64Length:
            base64.length,

          bytes,

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      return res.status(200).json({
        ok:
          bytes > 0,

        bytes,

        contentType:
          contentType ||
          null,

        base64Length:
          base64.length,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][PHOTO_BASE64_DEBUG][FATAL]",
        JSON.stringify({
          message:
            error?.message ||
            String(error),

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      return res.status(500).json({
        ok: false,
        error:
          "PHOTO_BASE64_DEBUG_FAILED",
      });
    }
  }
);


/*
 * STAFF_BUSINESS_PHOTO_BINARY_V1
 *
 * Android обход multipart/FormData.
 *
 * Клиент отправляет уже готовые байты JPEG/PNG/WEBP
 * напрямую в HTTP body.
 *
 * Старый multipart endpoint ниже НЕ изменяется.
 * DELETE endpoint НЕ изменяется.
 */

/*
 * STAFF PHOTO DIRECT STORAGE V1
 *
 * Авторизованная выдача подписанного URL для
 * прямой загрузки фотографий СТО в Supabase.
 *
 * Сам файл через Render не передаётся.
 */
/* AUTODEAR_STAFF_PHOTO_BATCH_V10
 * Sign up to two direct storage uploads with one staff auth request.
 * Backward-compatible: original /photo-upload-url is unchanged.
 * This endpoint never creates a station, writes a photo or changes ownership.
 */
app.post("/api/business-directory/staff/listings/photo-upload-urls", async (req, res) => {
  const startedAt = Date.now();
  try {
    if (!supabase) return res.status(503).json({ ok: false, error: "SUPABASE_NOT_CONFIGURED" });
    const { user } = await requireBusinessDirectoryStaffUser(req);
    const userId = String(user?.id || "").trim();
    if (!userId) return res.status(401).json({ ok: false, error: "AUTH_REQUIRED" });
    const mimeTypes = req.body?.mimeTypes;
    const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
    if (!Array.isArray(mimeTypes) || mimeTypes.length !== 2 ||
        !mimeTypes.every((type) => typeof type === "string" && Object.prototype.hasOwnProperty.call(extensions, type))) {
      return res.status(400).json({ ok: false, error: "INVALID_PHOTO_TYPES" });
    }
    const safeUserId = userId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const paths = mimeTypes.map((type) =>
      `${safeUserId}/staff_directory_${Date.now()}_${crypto.randomBytes(8).toString("hex")}.${extensions[type]}`
    );
    const signed = await Promise.all(paths.map((path) =>
      supabase.storage.from("business-photos").createSignedUploadUrl(path)
    ));
    if (signed.some((item) => item?.error || !item?.data?.token)) {
      console.error("[AUTODEAR][STAFF_PHOTO_BATCH_V10][SIGN_FAILED]", { elapsedMs: Date.now() - startedAt });
      return res.status(502).json({ ok: false, error: "STAFF_PHOTO_SIGNED_URL_FAILED" });
    }
    console.log("[AUTODEAR][STAFF_PHOTO_BATCH_V10][SUCCESS]", {
      elapsedMs: Date.now() - startedAt, count: paths.length
    });
    return res.json({ ok: true, uploads: signed.map((item, i) => ({
      storageBucket: "business-photos", storagePath: paths[i], token: item.data.token
    })) });
  } catch (error) {
    console.error("[AUTODEAR][STAFF_PHOTO_BATCH_V10][FATAL]", error?.message || String(error));
    return res.status(Number(error?.statusCode || 500)).json({ ok: false, error: "STAFF_PHOTO_BATCH_FAILED" });
  }
});

app.post(
  "/api/business-directory/staff/listings/photo-upload-url",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      // STAFF_PHOTO_SIGN_TRACE_V1
      const signStartedAt = Date.now();

      console.log(
        "[AUTODEAR][STAFF_PHOTO_SIGNED][AUTH_BEGIN]"
      );

      const { user } =
        await requireBusinessDirectoryStaffUser(req);

      console.log(
        "[AUTODEAR][STAFF_PHOTO_SIGNED][AUTH_OK]",
        Date.now() - signStartedAt
      );

      const userId = String(user?.id || "").trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error: "AUTH_REQUIRED",
        });
      }

      const mimeType = String(
        req.body?.mimeType || "image/jpeg"
      ).trim().toLowerCase();

      const extensions = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
      };

      const extension = extensions[mimeType];

      if (!extension) {
        return res.status(415).json({
          ok: false,
          error: "STAFF_BUSINESS_PHOTO_TYPE_UNSUPPORTED",
        });
      }

      const safeUserId =
        userId.replace(/[^a-zA-Z0-9_-]/g, "_");

      const storageBucket = "business-photos";

      const storagePath =
        `${safeUserId}/staff_directory_${Date.now()}_${crypto.randomBytes(8).toString("hex")}.${extension}`;

      console.log(
        "[AUTODEAR][STAFF_PHOTO_SIGNED][STORAGE_BEGIN]",
        Date.now() - signStartedAt
      );

      const { data, error } = await supabase.storage
        .from(storageBucket)
        .createSignedUploadUrl(storagePath);

      console.log(
        "[AUTODEAR][STAFF_PHOTO_SIGNED][STORAGE_DONE]",
        Date.now() - signStartedAt,
        error?.message || "OK"
      );

      if (error || !data?.token) {
        console.error(
          "[AUTODEAR][STAFF_PHOTO_SIGNED][CREATE_ERROR]",
          error?.message || "TOKEN_MISSING"
        );

        return res.status(502).json({
          ok: false,
          error: "STAFF_PHOTO_SIGNED_URL_FAILED",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_PHOTO_SIGNED][CREATED]",
        JSON.stringify({
          storageBucket,
          storagePath,
        })
      );

      return res.json({
        ok: true,
        storageBucket,
        storagePath,
        token: data.token,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][STAFF_PHOTO_SIGNED][FATAL]",
        error?.message || String(error)
      );

      return res.status(
        Number(error?.statusCode || 500)
      ).json({
        ok: false,
        error: error?.message || "STAFF_PHOTO_SIGNED_URL_FAILED",
      });
    }
  }
);

app.post(
  "/api/business-directory/staff/listings/photo-binary",
    (req, res, next) => {
      const requestStartedAt = Date.now();

      console.log(
        "[AUTODEAR][STAFF_PHOTO_BINARY][HTTP_ARRIVED]",
        JSON.stringify({
          method: req.method,
          contentType: req.headers["content-type"] || null,
          contentLength: req.headers["content-length"] || null,
          transferEncoding: req.headers["transfer-encoding"] || null,
        })
      );

      res.once("finish", () => {
        console.log(
          "[AUTODEAR][STAFF_PHOTO_BINARY][HTTP_FINISHED]",
          JSON.stringify({
            status: res.statusCode,
            elapsedMs: Date.now() - requestStartedAt,
          })
        );
      });

      res.once("close", () => {
        if (!res.writableFinished) {
          console.warn(
            "[AUTODEAR][STAFF_PHOTO_BINARY][HTTP_CLOSED]",
            JSON.stringify({
              elapsedMs: Date.now() - requestStartedAt,
            })
          );
        }
      });

      next();
    },
    (req, res, next) => {
      const contentType =
        String(
          req.headers?.["content-type"] || ""
        )
          .split(";")[0]
          .trim()
          .toLowerCase();

      if (
        contentType ===
        "application/json"
      ) {
        return express.json({
          limit: "12mb",
        })(req, res, next);
      }

      return express.raw({
        type: [
          "image/jpeg",
          "image/png",
          "image/webp",
          "application/octet-stream",
        ],
        limit: "8mb",
      })(req, res, next);
    },
    async (req, res) => {
    const startedAt =
      Date.now();

    try {
      console.log(
        "[AUTODEAR][STAFF_PHOTO_BINARY][BEGIN]",
        JSON.stringify({
          contentType:
            req.headers?.["content-type"] ||
            null,

          contentLength:
            req.headers?.["content-length"] ||
            null,
        })
      );

      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const {
        user,
      } =
        await requireBusinessDirectoryStaffUser(
          req
        );

      const userId =
        String(
          user?.id || ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            "AUTH_REQUIRED",
        });
      }

      const jsonBody =
          req.body &&
          typeof req.body ===
            "object" &&
          !Buffer.isBuffer(
            req.body
          )
            ? req.body
            : null;

        const base64 =
          String(
            jsonBody?.base64 ||
              ""
          ).trim();

        let fileBuffer = null;

        if (
          Buffer.isBuffer(
            req.body
          )
        ) {
          fileBuffer =
            req.body;
        } else if (
          base64
        ) {
          try {
            fileBuffer =
              Buffer.from(
                base64,
                "base64"
              );
          } catch {
            return res.status(400).json({
              ok: false,
              error:
                "STAFF_BUSINESS_PHOTO_BASE64_INVALID",
              message:
                "Некорректные данные фотографии.",
            });
          }
        }

        if (
          !fileBuffer ||
          !fileBuffer.length
        ) {
          return res.status(400).json({
            ok: false,
            error:
              "STAFF_BUSINESS_PHOTO_REQUIRED",
            message:
              "Добавьте фотографию сервиса.",
          });
        }

        const MAX_PHOTO_BYTES =
          8 * 1024 * 1024;

        if (
          fileBuffer.length >
          MAX_PHOTO_BYTES
        ) {
          return res.status(413).json({
            ok: false,
            error:
              "STAFF_BUSINESS_PHOTO_TOO_LARGE",
            message:
              "Фотография слишком большая.",
          });
        }

        const rawContentType =
          String(
            req.headers?.["content-type"] ||
              ""
          )
            .split(";")[0]
            .trim()
            .toLowerCase();

        const jsonContentType =
          String(
            jsonBody?.contentType ||
              ""
          )
            .trim()
            .toLowerCase();

        const mimeType =
          [
            "image/jpeg",
            "image/png",
            "image/webp",
          ].includes(
            rawContentType
          )
            ? rawContentType
            : [
                "image/jpeg",
                "image/png",
                "image/webp",
              ].includes(
                jsonContentType
              )
              ? jsonContentType
              : "image/jpeg";

        const extensionByMime = {
        "image/jpeg":
          "jpg",
        "image/png":
          "png",
        "image/webp":
          "webp",
      };

      const extension =
        extensionByMime[
          mimeType
        ];

      if (!extension) {
        return res.status(415).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_TYPE_UNSUPPORTED",
          message:
            "Поддерживаются фотографии JPG, PNG и WEBP.",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_PHOTO_BINARY][FILE_READY]",
        JSON.stringify({
          bytes:
            fileBuffer.length,

          mimeType,

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      const safeUserId =
        userId.replace(
          /[^a-zA-Z0-9_-]/g,
          "_"
        );

      const storagePath =
        `${safeUserId}/staff_directory_${Date.now()}_${crypto
          .randomBytes(4)
          .toString("hex")}.${extension}`;

      console.log(
        "[AUTODEAR][STAFF_PHOTO_BINARY][STORAGE_BEGIN]",
        JSON.stringify({
          storagePath,
          bytes:
            fileBuffer.length,
          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      const {
        error:
          uploadError,
      } =
        await supabase
          .storage
          .from(
            "business-photos"
          )
          .upload(
            storagePath,
            fileBuffer,
            {
              contentType:
                mimeType,

              upsert:
                false,
            }
          );

      if (uploadError) {
        console.error(
          "[AUTODEAR][STAFF_PHOTO_BINARY][STORAGE_ERROR]",
          JSON.stringify({
            code:
              uploadError.code ||
              null,

            message:
              uploadError.message ||
              null,

            elapsedMs:
              Date.now() -
              startedAt,
          })
        );

        return res.status(502).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_UPLOAD_FAILED",
          message:
            "Не удалось загрузить фотографию сервиса.",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_PHOTO_BINARY][STORAGE_END]",
        JSON.stringify({
          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      const {
        data:
          publicData,
      } =
        supabase
          .storage
          .from(
            "business-photos"
          )
          .getPublicUrl(
            storagePath
          );

      const photoUrl =
        String(
          publicData
            ?.publicUrl ||
            ""
        ).trim();

      if (!photoUrl) {
        await supabase
          .storage
          .from(
            "business-photos"
          )
          .remove([
            storagePath,
          ])
          .catch(
            () => null
          );

        return res.status(502).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_URL_FAILED",
          message:
            "Не удалось получить ссылку на фотографию.",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_PHOTO_BINARY][SUCCESS]",
        JSON.stringify({
          bytes:
            fileBuffer.length,

          storagePath,

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      return res.status(201).json({
        ok: true,
        photoUrl,
        storagePath,
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][STAFF_PHOTO_BINARY][FATAL]",
        JSON.stringify({
          message:
            error?.message ||
            String(error),

          elapsedMs:
            Date.now() -
            startedAt,
        })
      );

      return res
        .status(
          Number(
            error?.statusCode ||
              500
          )
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "STAFF_BUSINESS_PHOTO_BINARY_FAILED",
        });
    }
  }
);

/*
 * STAFF_BUSINESS_PHOTO_PROXY_V1
 *
 * Staff mobile clients must not upload directly to Supabase Storage.
 * The authenticated AUTODEAR backend receives the image and performs
 * the Storage operation server-side.
 */
app.post(
  "/api/business-directory/staff/listings/photo",

  /*
   * STAFF_PHOTO REQUEST DIAGNOSTICS
   *
   * Этот middleware находится ДО multer.
   * Поэтому мы увидим даже ситуацию,
   * когда multipart-загрузка не доходит
   * до основного route handler.
   */
  (req, res, next) => {
    const startedAt =
      Date.now();

    console.log(
      "[AUTODEAR][STAFF_PHOTO][REQUEST_BEGIN]",
      JSON.stringify({
        method:
          req.method,

        url:
          req.originalUrl,

        contentType:
          req.headers?.["content-type"] ||
          null,

        contentLength:
          req.headers?.["content-length"] ||
          null,
      })
    );

    req.on(
      "aborted",
      () => {
        console.warn(
          "[AUTODEAR][STAFF_PHOTO][REQUEST_ABORTED]",
          JSON.stringify({
            elapsedMs:
              Date.now() -
              startedAt,
          })
        );
      }
    );

    req.on(
      "error",
      (error) => {
        console.warn(
          "[AUTODEAR][STAFF_PHOTO][REQUEST_ERROR]",
          JSON.stringify({
            elapsedMs:
              Date.now() -
              startedAt,

            message:
              error?.message ||
              String(error),
          })
        );
      }
    );

    next();
  },

  /*
   * Оборачиваем существующий multer
   * только для диагностики.
   *
   * Сам businessCardPhotoUpload
   * и его настройки НЕ меняются.
   */
  (req, res, next) => {
    const uploadStartedAt =
      Date.now();

    const uploadMiddleware =
      businessCardPhotoUpload.single(
        "image"
      );

    uploadMiddleware(
      req,
      res,
      (error) => {
        if (error) {
          console.error(
            "[AUTODEAR][STAFF_PHOTO][MULTIPART_ERROR]",
            JSON.stringify({
              elapsedMs:
                Date.now() -
                uploadStartedAt,

              name:
                error?.name ||
                null,

              code:
                error?.code ||
                null,

              message:
                error?.message ||
                String(error),
            })
          );

          next(error);
          return;
        }

        console.log(
          "[AUTODEAR][STAFF_PHOTO][MULTIPART_END]",
          JSON.stringify({
            elapsedMs:
              Date.now() -
              uploadStartedAt,

            hasFile:
              Boolean(
                req.file
              ),

            size:
              req.file?.size ||
              0,

            mimetype:
              req.file?.mimetype ||
              null,

            originalname:
              req.file?.originalname ||
              null,
          })
        );

        next();
      }
    );
  },
  async (req, res) => {
    try {
      const routeStartedAt =
        Date.now();

      console.log(
        "[AUTODEAR][STAFF_PHOTO][ROUTE_BEGIN]"
      );

      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authStartedAt =
        Date.now();

      console.log(
        "[AUTODEAR][STAFF_PHOTO][AUTH_BEGIN]"
      );

      const {
        user,
      } =
        await requireBusinessDirectoryStaffUser(
          req
        );

      const userId =
        String(
          user?.id || ""
        ).trim();

      console.log(
        "[AUTODEAR][STAFF_PHOTO][AUTH_END]",
        JSON.stringify({
          elapsedMs:
            Date.now() -
            authStartedAt,

          ok:
            Boolean(
              userId
            ),
        })
      );

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            "AUTH_REQUIRED",
        });
      }

      const file =
        req.file;

      console.log(
        "[AUTODEAR][STAFF_PHOTO][FILE_READY]",
        JSON.stringify({
          hasFile:
            Boolean(file),

          size:
            file?.size ||
            file?.buffer?.length ||
            0,

          mimetype:
            file?.mimetype ||
            null,

          originalname:
            file?.originalname ||
            null,
        })
      );

      if (!file?.buffer?.length) {
        return res.status(400).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_REQUIRED",
          message:
            "Добавьте фотографию сервиса.",
        });
      }

      const mimeType =
        String(
          file.mimetype || ""
        ).toLowerCase();

      const extensionByMime = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
      };

      const extension =
        extensionByMime[
          mimeType
        ];

      if (!extension) {
        return res.status(415).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_TYPE_UNSUPPORTED",
          message:
            "Поддерживаются фотографии JPG, PNG и WEBP.",
        });
      }

      const safeUserId =
        userId.replace(
          /[^a-zA-Z0-9_-]/g,
          "_"
        );

      const storagePath =
        `${safeUserId}/staff_directory_${Date.now()}_${crypto
          .randomBytes(4)
          .toString("hex")}.${extension}`;

      const storageStartedAt =
        Date.now();

      console.log(
        "[AUTODEAR][STAFF_PHOTO][STORAGE_BEGIN]",
        JSON.stringify({
          storagePath,
          size:
            file?.size ||
            file?.buffer?.length ||
            0,

          mimeType,
        })
      );

      const {
        error:
          uploadError,
      } =
        await supabase
          .storage
          .from(
            "business-photos"
          )
          .upload(
            storagePath,
            file.buffer,
            {
              contentType:
                mimeType,
              upsert:
                false,
            }
          );

      console.log(
        "[AUTODEAR][STAFF_PHOTO][STORAGE_END]",
        JSON.stringify({
          elapsedMs:
            Date.now() -
            storageStartedAt,

          ok:
            !uploadError,

          code:
            uploadError?.code ||
            null,

          message:
            uploadError?.message ||
            null,
        })
      );

      if (uploadError) {
        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_PHOTO_UPLOAD_ERROR]",
          JSON.stringify({
            code:
              uploadError.code ||
              null,
            message:
              uploadError.message ||
              null,
          })
        );

        return res.status(502).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_UPLOAD_FAILED",
          message:
            "Не удалось загрузить фотографию сервиса.",
        });
      }

      const {
        data:
          publicData,
      } =
        supabase
          .storage
          .from(
            "business-photos"
          )
          .getPublicUrl(
            storagePath
          );

      const photoUrl =
        String(
          publicData
            ?.publicUrl ||
          ""
        ).trim();

      if (!photoUrl) {
        await supabase
          .storage
          .from(
            "business-photos"
          )
          .remove([
            storagePath,
          ])
          .catch(
            () => null
          );

        return res.status(502).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_URL_FAILED",
          message:
            "Не удалось получить ссылку на фотографию.",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_PHOTO][ROUTE_SUCCESS]",
        JSON.stringify({
          elapsedMs:
            Date.now() -
            routeStartedAt,

          storagePath,
        })
      );

      return res.status(201).json({
        ok: true,
        photoUrl,
        storagePath,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_PHOTO_FATAL]",
        JSON.stringify({
          status,
          message:
            error?.message ||
            String(error),
        })
      );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "STAFF_BUSINESS_PHOTO_FAILED",
        });
    }
  }
);


app.delete(
  "/api/business-directory/staff/listings/photo",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const {
        user,
      } =
        await requireBusinessDirectoryStaffUser(
          req
        );

      const userId =
        String(
          user?.id || ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            "AUTH_REQUIRED",
        });
      }

      const safeUserId =
        userId.replace(
          /[^a-zA-Z0-9_-]/g,
          "_"
        );

      const storagePath =
        String(
          req.body
            ?.storagePath ||
          ""
        )
          .trim()
          .replace(
            /^\/+/,
            ""
          );

      const requiredPrefix =
        `${safeUserId}/staff_directory_`;

      if (
        !storagePath ||
        !storagePath.startsWith(
          requiredPrefix
        ) ||
        storagePath.includes(
          ".."
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_PATH_INVALID",
        });
      }

      const {
        error:
          removeError,
      } =
        await supabase
          .storage
          .from(
            "business-photos"
          )
          .remove([
            storagePath,
          ]);

      if (removeError) {
        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_PHOTO_DELETE_ERROR]",
          JSON.stringify({
            code:
              removeError.code ||
              null,
            message:
              removeError.message ||
              null,
          })
        );

        return res.status(502).json({
          ok: false,
          error:
            "STAFF_BUSINESS_PHOTO_DELETE_FAILED",
        });
      }

      return res.json({
        ok: true,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      return res
        .status(
          status
        )
        .json({
          ok: false,
          error:
            error?.message ||
            "STAFF_BUSINESS_PHOTO_DELETE_FAILED",
        });
    }
  }
);


/*
 * Dry-run duplicate check for AUTODEAR staff.
 *
 * IMPORTANT:
 * - creates nothing;
 * - changes no ownership;
 * - returns only possible matches;
 * - the real POST /staff/listings performs the same
 *   duplicate protection again to avoid races.
 */
app.post(
  "/api/business-directory/staff/listings/check",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      await requireBusinessDirectoryStaffUser(
        req
      );

      const body =
        req.body &&
        typeof req.body ===
          "object" &&
        !Array.isArray(
          req.body
        )
          ? req.body
          : {};

      const name =
        String(
          body.name || ""
        ).trim();

      const address =
        String(
          body.address || ""
        ).trim();

      const city =
        String(
          body.city || ""
        ).trim();

      const phone =
        String(
          body.phone || ""
        ).trim();

      if (!name) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_NAME_REQUIRED",
          message:
            "Укажите название сервиса.",
        });
      }

      if (!address) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_ADDRESS_REQUIRED",
          message:
            "Укажите адрес сервиса.",
        });
      }

      const candidates =
        await findBusinessListingDuplicateCandidates({
          name,
          address,
          city,
          phone,
        });

      /*
       * 70+:
       * - точный телефон;
       * - адрес + название;
       * - другие сильные комбинации.
       *
       * Один только адрес = 50 и НЕ блокирует создание.
       */
      const blockingCandidates =
        candidates
          .filter(
            (item) =>
              Number(
                item.matchScore ||
                0
              ) >= 70
          )
          .slice(
            0,
            5
          );

      console.log(
        "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DUPLICATE_CHECK]",
        {
          name,
          city:
            city || null,

          candidates:
            candidates.length,

          blocking:
            blockingCandidates
              .length,
        }
      );

      return res.json({
        ok: true,

        duplicate:
          blockingCandidates.length >
          0,

        candidates:
          blockingCandidates,

        possibleCandidates:
          candidates
            .filter(
              (item) =>
                Number(
                  item.matchScore ||
                  0
                ) < 70
            )
            .slice(
              0,
              5
            ),
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DUPLICATE_CHECK_FATAL]",
        {
          status,

          message:
            error?.message ||
            String(
              error
            ),
        }
      );

      return res
        .status(
          status
        )
        .json({
          ok: false,

          error:
            error?.message ||
            "BUSINESS_LISTING_DUPLICATE_CHECK_FAILED",
        });
    }
  }
);



/*
 * STAFF_CREATE_RESULT_ENDPOINT_V1
 * Authenticated recovery of a staff listing creation result.
 */
app.get(
  "/api/business-directory/staff/listings/create-result/:requestId",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(503).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      const { user } =
        await requireBusinessDirectoryStaffUser(req);

      const requestId =
        String(req.params.requestId || "").trim();

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)
      ) {
        return res.status(400).json({
          ok: false,
          error: "STAFF_CREATE_REQUEST_ID_INVALID",
        });
      }

      const { data: station, error } =
        await supabase
          .from("stations")
          .select(
            "id,name,address,city,phone,directions,services,photo_url,gallery,ownership_status,created_at,staff_create_completed_at,created_source,owner_id,is_active,status"
          )
          .eq("staff_create_request_id", requestId)
          .eq("created_by_user_id", user.id)
          .maybeSingle();

      if (error) {
        console.error(
          "[AUTODEAR][STAFF_CREATE][RESULT_LOOKUP_ERROR]",
          error
        );

        return res.status(503).json({
          ok: false,
          error: "STAFF_CREATE_RESULT_UNAVAILABLE",
        });
      }

      if (!station) {
        // AUTODEAR_DURABLE_STAFF_REQUEST_V3561D
        const { data: queuedRequest, error: queueLookupError } =
          await supabase
            .from("staff_service_create_requests")
            .select("status,station_id,created_at")
            .eq("request_id", requestId)
            .eq("created_by_user_id", user.id)
            .maybeSingle();

        if (queueLookupError) {
          return res.status(503).json({
            ok: false,
            error: "STAFF_QUEUE_LOOKUP_FAILED",
            pendingVerification: true,
          });
        }

        if (queuedRequest) {
          return res.status(202).json({
            ok: false,
            pendingVerification: true,
            requestSaved: true,
            status: queuedRequest.status,
            requestId,
          });
        }

        return res.status(404).json({
          ok: false,
          pendingVerification: true,
          error: "STAFF_CREATE_NOT_FOUND",
        });
      }

      /* AUTODEAR_STAFF_RECOVERY_RECONCILE_V7
       * Recovery may run after stations and station_services were persisted,
       * but the final completion timestamp failed to write. Never create a
       * second station here. Reconcile ONLY owned-by-this-request, public,
       * unclaimed staff-created records older than 10 seconds. Verify the
       * stored service title multiset against the station snapshot first.
       * No client-supplied list and no self-declared success are trusted.
       */
      if (!station.staff_create_completed_at &&
          station.created_source === "autodear_staff" &&
          !station.owner_id &&
          station.ownership_status === "unclaimed" &&
          station.is_active === true &&
          station.status === "active" &&
          Number.isFinite(Date.parse(station.created_at)) &&
          Date.now() - Date.parse(station.created_at) > 10000) {
        const titles = Array.isArray(station.services) ? station.services : null;
        if (titles && titles.length <= 100 && titles.every(x => typeof x === "string")) {
          const { data: serviceRows, error: serviceError } = await supabase
            .from("station_services")
            .select("title")
            .eq("station_id", station.id)
            .limit(101);
          if (!serviceError && Array.isArray(serviceRows)) {
            const clean = (v) => String(v || "").trim();
            const expected = titles.map(clean).sort();
            const actual = serviceRows.map(row => clean(row.title)).sort();
            const exactlyMatches = expected.length === actual.length &&
              expected.every((title, index) => title && title === actual[index]);
            if (exactlyMatches) {
              const { data: finalized, error: finalizeError } = await supabase
                .from("stations")
                .update({ staff_create_completed_at: new Date().toISOString() })
                .eq("id", station.id)
                .eq("staff_create_request_id", requestId)
                .eq("created_by_user_id", user.id)
                .eq("created_source", "autodear_staff")
                .eq("ownership_status", "unclaimed")
                .eq("is_active", true)
                .eq("status", "active")
                .is("owner_id", null)
                .is("staff_create_completed_at", null)
                .select("staff_create_completed_at")
                .maybeSingle();
              if (!finalizeError && finalized?.staff_create_completed_at) {
                station.staff_create_completed_at = finalized.staff_create_completed_at;
                console.log("[AUTODEAR][STAFF_CREATE][RECOVERY_RECONCILED]", { stationId: station.id });
              } else if (finalizeError) {
                console.warn("[AUTODEAR][STAFF_CREATE][RECOVERY_FINALIZE_FAILED]", finalizeError.code || "unknown");
              } else {
                // Another request may have finalized concurrently; read status only.
                const { data: concurrent } = await supabase.from("stations")
                  .select("staff_create_completed_at")
                  .eq("id", station.id).eq("staff_create_request_id", requestId)
                  .eq("created_by_user_id", user.id).maybeSingle();
                if (concurrent?.staff_create_completed_at) {
                  station.staff_create_completed_at = concurrent.staff_create_completed_at;
                }
              }
            } else {
              console.warn("[AUTODEAR][STAFF_CREATE][RECOVERY_INCOMPLETE_SERVICES]", {
                stationId: station.id, expected: expected.length, actual: actual.length
              });
            }
          } else if (serviceError) {
            console.warn("[AUTODEAR][STAFF_CREATE][RECOVERY_SERVICE_CHECK_FAILED]", serviceError.code || "unknown");
          }
        }
      }

      if (!station.staff_create_completed_at) {
        return res.status(202).json({
          ok: false,
          pendingVerification: true,
          listing: {
            id: station.id,
            name: station.name,
          },
        });
      }

      return res.status(200).json({
        ok: true,
        recovered: true,
        listing: {
          id: station.id,
          name: station.name,
          address: station.address,
          city: station.city,
          phone: station.phone,
          directions: station.directions || [],
          services: station.services || [],
          photoUrl: station.photo_url || null,
          gallery: station.gallery || [],
          ownershipStatus: station.ownership_status,
          createdAt: station.created_at,
        },
      });
    } catch (error) {
      const status = Number(error?.statusCode || 500);

      console.error(
        "[AUTODEAR][STAFF_CREATE][RESULT_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error: "STAFF_CREATE_RESULT_FAILED",
      });
    }
  }
);

/*
 * Staff creates a public ownerless business listing.
 *
 * Ownership is NOT assigned here.
 * A business user starts confirmation later through
 * the persistent ownership-claim workflow.
 */
async function processStaffListingQueueV3561F2(
  req, res, trustedQueueUserV3561F2 = null, leaseGuardV3561N1 = null
) {
    const diagnosticRequestId =
      crypto.randomUUID();

    const diagnosticStartedAt =
      Date.now();

    /*
     * STAFF_CREATE_DIAGNOSTICS_V3
     *
     * finish = Express successfully completed the HTTP response.
     * Preserve the last business stage before response_finished,
     * otherwise the useful failure stage is lost.
     *
     * close without finish = connection ended before response completed.
     */
    let diagnosticResponseFinished =
      false;

    res.on(
      "finish",
      () => {
        diagnosticResponseFinished =
          true;

        const previousDiagnostic =
          getStaffCreateDiagnosticV3560E(diagnosticRequestId);

        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "response_finished",
          {
            httpStatus:
              res.statusCode,

            previousStage:
              previousDiagnostic
                ?.stage ||
              null,

            previousHasError:
              previousDiagnostic
                ?.hasError ===
              true,

            previousStationCreated:
              previousDiagnostic
                ?.stationCreated ===
              true,
          }
        );
      }
    );

    res.on(
      "close",
      () => {
        if (
          diagnosticResponseFinished
        ) {
          return;
        }

        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "response_closed_before_finish",
          {
            httpStatus:
              res.statusCode,
          }
        );
      }
    );

    markStaffBusinessListingCreateDiagnostic(
      diagnosticRequestId,
      diagnosticStartedAt,
      "received"
    );

    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "auth_start"
      );

      const { user } = trustedQueueUserV3561F2
        ? { user: trustedQueueUserV3561F2 }
        : await requireBusinessDirectoryStaffUser(req);

      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "auth_done"
      );

      const body =
        req.body &&
        typeof req.body === "object" &&
        !Array.isArray(req.body)
          ? req.body
          : {};

      /*
       * STAFF_CREATE_REQUEST_ID_V1
       * Client-generated UUID for safe creation retries.
       */
      const staffCreateRequestId =
        String(body?.requestId || "").trim();

      if (
        staffCreateRequestId &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          staffCreateRequestId
        )
      ) {
        return res.status(400).json({
          ok: false,
          error: "STAFF_CREATE_REQUEST_ID_INVALID",
          message: "Некорректный идентификатор операции.",
        });
      }



      // AUTODEAR_DURABLE_STAFF_REQUEST_V3561D
      // A received request must survive a mobile network failure.
      // This is a receipt, NOT proof that station creation succeeded.
      if (staffCreateRequestId) {
        const { data: savedRequest, error: readRequestError } =
          await supabase
            .from("staff_service_create_requests")
            .select("request_id,created_by_user_id,status")
            .eq("request_id", staffCreateRequestId)
            .maybeSingle();

        if (readRequestError) {
          console.error(
            "[AUTODEAR][STAFF_QUEUE][LOOKUP_FAILED]",
            readRequestError.code
          );
          return res.status(503).json({
            ok: false,
            error: "STAFF_QUEUE_UNAVAILABLE",
          });
        }

        if (savedRequest &&
            savedRequest.created_by_user_id !== user.id) {
          return res.status(409).json({
            ok: false,
            error: "STAFF_CREATE_REQUEST_CONFLICT",
          });
        }

        if (!savedRequest) {
          const serializedRequest = JSON.stringify(body);

          if (serializedRequest.length > 250000) {
            return res.status(413).json({
              ok: false,
              error: "STAFF_CREATE_PAYLOAD_TOO_LARGE",
            });
          }

          const { error: saveRequestError } = await supabase
            .from("staff_service_create_requests")
            .insert({
              request_id: staffCreateRequestId,
              created_by_user_id: user.id,
              payload: body,
              status: "submitted",
            });

          if (saveRequestError) {
            if (saveRequestError.code === "23505") {
              const { data: concurrent, error: concurrentError } =
                await supabase
                  .from("staff_service_create_requests")
                  .select("created_by_user_id")
                  .eq("request_id", staffCreateRequestId)
                  .maybeSingle();

              if (concurrentError ||
                  concurrent?.created_by_user_id !== user.id) {
                return res.status(409).json({
                  ok: false,
                  error: "STAFF_CREATE_REQUEST_CONFLICT",
                });
              }
            } else {
              console.error(
                "[AUTODEAR][STAFF_QUEUE][SAVE_FAILED]",
                saveRequestError.code
              );
              return res.status(503).json({
                ok: false,
                error: "STAFF_QUEUE_SAVE_FAILED",
              });
            }
          }
        }

        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "request_saved_in_supabase"
        );
      }

      const name =
        String(
          body.name || ""
        ).trim();

      const address =
        String(
          body.address || ""
        ).trim();

      const city =
        String(
          body.city || ""
        ).trim();

      const phone =
        String(
          body.phone || ""
        ).trim();

      /*
       * STAFF_DIRECTORY_WORK_SCHEDULE_FINAL_V1
       */
      const effectivePhone =
        String(phone || "")
          .replace(/\D/g, "")
          .length > 1
            ? phone
            : "";

      const works24x7 =
        body.works24x7 === true ||
        body.works_24_7 === true;

      const rawWorkSchedule =
        Array.isArray(
          body.workSchedule
        )
          ? body.workSchedule
          : Array.isArray(
              body.work_schedule
            )
          ? body.work_schedule
          : [];

      const dayDefinitions = [
        ["mon", "Понедельник", "Пн"],
        ["tue", "Вторник", "Вт"],
        ["wed", "Среда", "Ср"],
        ["thu", "Четверг", "Чт"],
        ["fri", "Пятница", "Пт"],
        ["sat", "Суббота", "Сб"],
        ["sun", "Воскресенье", "Вс"],
      ];

      const workSchedule =
        dayDefinitions.map(
          ([id, title, short]) => {
            const source =
              rawWorkSchedule.find(
                (item) =>
                  String(
                    item?.id || ""
                  )
                    .trim()
                    .toLowerCase() ===
                  id
              );

            return {
              id,
              title,
              short,

              enabled:
                source?.enabled ===
                true,

              open:
                String(
                  source?.open ||
                    "08:00"
                ).trim(),

              close:
                String(
                  source?.close ||
                    "18:00"
                ).trim(),
            };
          }
        );

      if (!works24x7) {
        const activeDays =
          workSchedule.filter(
            (day) =>
              day.enabled
          );

        if (!activeDays.length) {
          return res
            .status(400)
            .json({
              ok: false,

              error:
                "BUSINESS_LISTING_WORK_SCHEDULE_REQUIRED",

              message:
                "Выберите хотя бы один рабочий день.",
            });
        }

        const timePattern =
          /^([01]\d|2[0-3]):[0-5]\d$/;

        const invalidDay =
          activeDays.find(
            (day) =>
              !timePattern.test(
                day.open
              ) ||
              !timePattern.test(
                day.close
              ) ||
              day.open ===
                day.close
          );

        if (invalidDay) {
          return res
            .status(400)
            .json({
              ok: false,

              error:
                "BUSINESS_LISTING_WORK_SCHEDULE_INVALID",

              message:
                `Проверьте график для дня «${invalidDay.title}».`,
            });
        }
      }

      const workHours =
        works24x7
          ? "Круглосуточно"
          : (
              String(
                body.workHours ||
                  body.work_hours ||
                  ""
              ).trim() ||
              workSchedule
                .filter(
                  (day) =>
                    day.enabled
                )
                .map(
                  (day) =>
                    `${day.short} · ${day.open}–${day.close}`
                )
                .join("; ")
            );



      const addressFull =
        String(
          body.addressFull ||
          body.address_full ||
          address ||
          ""
        ).trim();

      const latitudeValue =
        body.latitude == null ||
        body.latitude === ""
          ? null
          : Number(
              body.latitude
            );

      const longitudeValue =
        body.longitude == null ||
        body.longitude === ""
          ? null
          : Number(
              body.longitude
            );

      const latitude =
        Number.isFinite(
          latitudeValue
        )
          ? latitudeValue
          : null;

      const longitude =
        Number.isFinite(
          longitudeValue
        )
          ? longitudeValue
          : null;

      const rawPhotoUrl =
        String(
          body.photoUrl ||
          body.photo_url ||
          ""
        ).trim();

      const photoUrl =
        normalizeBusinessListingPhotoUrl(
          rawPhotoUrl
        );

      const allowDuplicate =
        body.allowDuplicate ===
        true;

      /*
       * Classification comes from the canonical
       * AUTODEAR business catalog selected by staff.
       *
       * These are explicit whitelisted fields only.
       * No arbitrary client properties are spread
       * into the stations row.
       */
      const directions =
        Array.from(
          new Set(
            (
              Array.isArray(
                body.directions
              )
                ? body.directions
                : []
            )
              .map(
                (item) =>
                  String(
                    item || ""
                  )
                    .trim()
                    .slice(
                      0,
                      80
                    )
              )
              .filter(
                Boolean
              )
          )
        ).slice(
          0,
          12
        );

      const requestedServices =
        Array.isArray(
          body.services
        )
          ? body.services
          : [];

      const requestedServiceMap =
        new Map();

      for (
        const raw of
        requestedServices
      ) {
        const serviceId =
          String(
            raw?.serviceId ||
            raw?.id ||
            ""
          ).trim();

        if (!serviceId) {
          continue;
        }

        requestedServiceMap.set(
          serviceId,
          {
            serviceId,

            direction:
              String(
                raw?.direction ||
                ""
              ).trim(),
          }
        );
      }

      const requestedServiceIds =
        Array.from(
          requestedServiceMap.keys()
        ).slice(
          0,
          100
        );

      let serviceCatalogRows = [];


      if (!name) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_NAME_REQUIRED",
        });
      }

      if (!address) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_ADDRESS_REQUIRED",
        });
      }


      if (!city) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CITY_REQUIRED",
          message:
            "Выберите город сервиса.",
        });
      }

      if (
        directions.length !== 1
      ) {
        return res.status(400).json({
          ok: false,

          error:
            "BUSINESS_LISTING_DIRECTION_REQUIRED",

          message:
            "Выберите одно направление бизнеса.",
        });
      }

      const primaryDirection =
        directions[0];


      if (
        requestedServiceIds.length
      ) {
        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "service_catalog_start",
          {
            serviceCount:
              requestedServiceIds.length,
          }
        );

        const {
          data: catalog,
          error: catalogError,
        } = await supabase
          .from("services")
          .select(
            [
              "id",
              "title",
              "category",
            ].join(",")
          )
          .in(
            "id",
            requestedServiceIds
          );

        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "service_catalog_done",
          {
            hasError:
              Boolean(
                catalogError
              ),
          }
        );

        if (catalogError) {
          console.error(
            "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_SERVICE_CATALOG_ERROR]",
            {
              userId:
                user.id,

              code:
                catalogError.code ||
                null,

              message:
                catalogError.message ||
                null,
            }
          );

          return res.status(500).json({
            ok: false,

            error:
              "SERVICE_CATALOG_LOOKUP_FAILED",
          });
        }

        serviceCatalogRows =
          Array.isArray(
            catalog
          )
            ? catalog
            : [];

        const validIds =
          new Set(
            serviceCatalogRows.map(
              (item) =>
                String(
                  item?.id ||
                  ""
                )
            )
          );

        const invalidIds =
          requestedServiceIds.filter(
            (serviceId) =>
              !validIds.has(
                serviceId
              )
          );

        if (
          invalidIds.length
        ) {
          markStaffBusinessListingCreateDiagnostic(
            diagnosticRequestId,
            diagnosticStartedAt,
            "rejected_unknown_service",
            {
              invalidCount:
                invalidIds.length,
            }
          );

          return res.status(400).json({
            ok: false,

            error:
              "UNKNOWN_SERVICE",

            invalidServiceIds:
              invalidIds,
          });
        }

        const invalidDirections =
          requestedServiceIds.filter(
            (serviceId) => {
              const requested =
                requestedServiceMap.get(
                  serviceId
                );

              const requestedDirection =
                String(
                  requested
                    ?.direction ||
                    ""
                ).trim();

              return (
                requestedDirection &&
                requestedDirection !==
                  primaryDirection
              );
            }
          );

        if (
          invalidDirections.length
        ) {
          markStaffBusinessListingCreateDiagnostic(
            diagnosticRequestId,
            diagnosticStartedAt,
            "rejected_direction_mismatch",
            {
              invalidCount:
                invalidDirections.length,
            }
          );

          return res.status(400).json({
            ok: false,

            error:
              "BUSINESS_SERVICE_DIRECTION_MISMATCH",

            invalidServiceIds:
              invalidDirections,
          });
        }
      }


      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "post_catalog_validation",
        {
          hasLatitude:
            latitude != null,

          hasLongitude:
            longitude != null,

          hasPhotoUrl:
            Boolean(
              photoUrl
            ),

          directionCount:
            directions.length,

          serviceCount:
            requestedServiceIds.length,
        }
      );

      // AUTODEAR_STAFF_GEO_OPTIONAL_V92
      // The written address is required; geocoder matches are NOT mandatory.
      // No guessed coordinates: missing latitude and longitude stay null.
      // A navigator may use the stored full address as a text query.
      // But if coordinates are supplied, they must be a valid pair.
      const geoSuppliedV92 =
        (body.latitude != null && body.latitude !== "") ||
        (body.longitude != null && body.longitude !== "");

      if (
        geoSuppliedV92 &&
        (
          latitude == null ||
          longitude == null ||
          latitude < -90 ||
          latitude > 90 ||
          longitude < -180 ||
          longitude > 180 ||
          (latitude === 0 && longitude === 0)
        )
      ) {
        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "rejected_geo_invalid",
          {
            hasLatitude: latitude != null,
            hasLongitude: longitude != null,
          }
        );
        return res.status(400).json({
          ok: false,
          error: "BUSINESS_LISTING_GEO_INVALID",
          message: "Проверьте координаты либо оставьте оба поля пустыми.",
        });
      }


      if (
        rawPhotoUrl &&
        !photoUrl
      ) {
        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "rejected_photo_invalid"
        );

        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_PHOTO_INVALID",
          message:
            "Фотография должна быть загружена в хранилище AUTODEAR.",
        });
      }



      /*
       * STAFF_CREATE_IDEMPOTENCY_LOOKUP_V1
       *
       * A retry with the same requestId must never
       * create a second station.
       */
      if (staffCreateRequestId) {
        const {
          data: existingStation,
          error: existingLookupError,
        } = await supabase
          .from("stations")
          .select(
            "id,name,address,city,phone,directions,services,photo_url,gallery,ownership_status,created_at,created_by_user_id,staff_create_completed_at"
          )
          .eq(
            "staff_create_request_id",
            staffCreateRequestId
          )
          .maybeSingle();

        if (existingLookupError) {
          console.error(
            "[AUTODEAR][STAFF_CREATE][IDEMPOTENCY_LOOKUP_ERROR]",
            existingLookupError
          );

          return res.status(503).json({
            ok: false,
            error: "STAFF_CREATE_RESULT_UNAVAILABLE",
          });
        }

        if (existingStation) {
          if (
            existingStation.created_by_user_id !== user.id
          ) {
            return res.status(409).json({
              ok: false,
              error: "STAFF_CREATE_REQUEST_CONFLICT",
            });
          }

          if (existingStation.staff_create_completed_at) {
            return res.status(200).json({
              ok: true,
              recovered: true,
              listing: {
                id: existingStation.id,
                name: existingStation.name,
                address: existingStation.address,
                city: existingStation.city,
                phone: existingStation.phone,
                directions: existingStation.directions || [],
                services: existingStation.services || [],
                photoUrl: existingStation.photo_url || null,
                gallery: existingStation.gallery || [],
                ownershipStatus: existingStation.ownership_status,
                createdAt: existingStation.created_at,
              },
            });
          }

          return res.status(202).json({
            ok: false,
            pendingVerification: true,
            listing: {
              id: existingStation.id,
              name: existingStation.name,
              address: existingStation.address,
            },
          });
        }
      }

      /*
       * Проверка выполняется ДО INSERT.
       *
       * Адрес сам по себе никогда не подтверждает,
       * что это один и тот же бизнес. Но он может
       * участвовать в оценке вместе с названием,
       * городом или телефоном.
       */
      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "duplicate_lookup_start"
      );

      const duplicateCandidates =
        await findBusinessListingDuplicateCandidates({
          name,
          address,
          city,
          phone,
        });

      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "duplicate_lookup_done",
        {
          candidateCount:
            duplicateCandidates.length,
        }
      );

      const blockingDuplicates =
        duplicateCandidates.filter(
          (item) =>
            item.blockingDuplicate === true
        );

      if (
        blockingDuplicates.length &&
        !allowDuplicate
      ) {
        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "rejected_duplicate",
          {
            duplicateCount:
              blockingDuplicates.length,
          }
        );

        return res.status(409).json({
          ok: false,

          error:
            "BUSINESS_LISTING_DUPLICATE_SUSPECTED",

          message:
            "Похоже, этот сервис уже есть в AUTODEAR.",

          candidates:
            blockingDuplicates.slice(
              0,
              5
            ),
        });
      }

      /*
       * IMPORTANT:
       * Do not pass arbitrary client fields into stations.
       * Keep the staff creation surface intentionally small.
       */
      const stationServiceTemplates =
        serviceCatalogRows.map(
          (catalogItem) => {
            const serviceId =
              String(
                catalogItem?.id ||
                ""
              );

            return {
              serviceId,

              title:
                String(
                  catalogItem?.title ||
                  "Услуга"
                ).trim(),

              direction:
                primaryDirection,
            };
          }
        );

      const services =
        stationServiceTemplates.map(
          (item) =>
            item.title
        );


      /* STAFF_CREATE_GALLERY_V7 */
      const incomingStaffGallery =
        typeof body !== "undefined" &&
        Array.isArray(body?.gallery)
          ? body.gallery
          : Array.isArray(req.body?.gallery)
            ? req.body.gallery
            : [];

      /*
       * STAFF_GALLERY_SECURITY_V1
       * Only accept images uploaded to this staff user's
       * own business-photos directory.
       */
      const staffPhotoPrefix =
        String(user.id || "")
          .replace(/[^a-zA-Z0-9_-]/g, "_") +
        "/staff_directory_";

      const validateStaffPhotoUrl = (value) => {
        const normalized =
          normalizeBusinessListingPhotoUrl(value);

        if (!normalized) {
          return null;
        }

        try {
          const parsed = new URL(normalized);
          const prefix =
            "/storage/v1/object/public/business-photos/";

          if (!parsed.pathname.startsWith(prefix)) {
            return null;
          }

          const objectPath =
            decodeURIComponent(
              parsed.pathname.slice(prefix.length)
            );

          if (
            !objectPath.startsWith(staffPhotoPrefix) ||
            objectPath.includes("..") ||
            objectPath.includes("\\")
          ) {
            return null;
          }

          return normalized;
        } catch {
          return null;
        }
      };

      const requestedStaffGallery = [
        ...(photoUrl ? [photoUrl] : []),
        ...incomingStaffGallery,
      ]
        .map((item) => String(item || "").trim())
        .filter(Boolean);

      const validatedStaffGallery =
        requestedStaffGallery.map(
          validateStaffPhotoUrl
        );

      if (
        validatedStaffGallery.some(
          (item) => !item
        )
      ) {
        return res.status(400).json({
          ok: false,
          error: "BUSINESS_LISTING_GALLERY_INVALID",
          message:
            "Фотографии должны быть загружены в хранилище AUTODEAR.",
        });
      }

      const staffGallery =
        Array.from(
          new Set(validatedStaffGallery)
        ).slice(0, 20);

            // AUTODEAR_STAFF_EXPERIENCE_V12: do not silently turn untrusted approximate modes into exact claims.
      if (body.experienceMode != null && !["exact", "more_than", "up_to"].includes(body.experienceMode)) {
        return res.status(400).json({ ok: false, error: "STAFF_EXPERIENCE_MODE_INVALID" });
      }
      if (body.experienceYears != null && body.experienceYears !== "" &&
          (!Number.isInteger(Number(body.experienceYears)) || Number(body.experienceYears) < 1 || Number(body.experienceYears) > 150)) {
        return res.status(400).json({ ok: false, error: "STAFF_EXPERIENCE_YEARS_INVALID" });
      }

const stationPayload = {
        // AUTODEAR_DIRECTOR_CARD_EDITOR_V1: do not fabricate service description or experience.
        description: String(body.description || "").trim().slice(0, 2000),
        experience_years:
          body.experienceYears == null || body.experienceYears === ""
            ? null
            : Number.isInteger(Number(body.experienceYears)) &&
              Number(body.experienceYears) >= 1 && Number(body.experienceYears) <= 150
              ? Number(body.experienceYears) : null,
        // AUTODEAR_STAFF_EXPERIENCE_V12: qualifier stays null for exact years and unknown years.
        experience_qualifier:
          (body.experienceYears === null || body.experienceYears === "" || body.experienceYears === undefined) ? null :
          body.experienceMode === "more_than" || body.experienceMode === "up_to"
            ? body.experienceMode : null,

        ...(staffCreateRequestId
          ? { staff_create_request_id: staffCreateRequestId }
          : {}),

        /*
         * STAFF_STATION_EXPLICIT_ID_V1
         *
         * stations.id is NOT NULL and has no database default.
         * Staff-created cards therefore receive a UUID here.
         */
        id:
          crypto.randomUUID(),

        owner_id: null,
        name,
        address,
        city: city || null,
        phone:
          effectivePhone ||
          null,

        work_hours:
          workHours,

        work_schedule:
          workSchedule,

        works_24_7:
          works24x7,

        /*
         * Карточка без подтверждённого владельца
         * не принимает онлайн-записи.
         */
        online_booking_enabled:
          false,

        directions,

        services,

        address_full:
          addressFull ||
          address,

        latitude,

        longitude,

        gallery:
          staffGallery,

        photos:
          staffGallery,

        images:
          staffGallery,
        ...(photoUrl
          ? {
              photo_url:
                photoUrl,
            }
          : {}),

        created_source:
          "autodear_staff",

        created_by_user_id:
          user.id,

        ownership_status:
          "unclaimed",

        claimed_by_user_id:
          null,

        claimed_at:
          null,

        /*
         * STAFF_PUBLIC_UNCLAIMED_V1
         *
         * Карточка, созданная сотрудником AUTODEAR,
         * сразу видна в публичном каталоге.
         * Владение при этом НЕ передаётся:
         * owner_id остаётся null,
         * ownership_status остаётся unclaimed.
         */
        status:
          "active",

        is_active:
          true,

        is_verified:
          false,
      };

      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "station_insert_start"
      );

      // AUTODEAR_QUEUE_LEASE_GUARD_V3561N1
      if (leaseGuardV3561N1) await leaseGuardV3561N1("station_insert");

      const {
        data: station,
        error: stationError,
      } = await supabase
        .from("stations")
        .insert(
          stationPayload
        )
        .select(
          [
            "id",
            "owner_id",
            "name",
            "address",
            "city",
            "phone",
            "directions",
            "services",
            "photo_url",
            "gallery",
            "photos",
            "images",
            "created_source",
            "created_by_user_id",
            "ownership_status",
            "created_at",
          ].join(",")
        )
        .single();

      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "station_insert_done",
        {
          hasError:
            Boolean(
              stationError
            ),

          stationCreated:
            Boolean(
              station?.id
            ),
        }
      );

      if (stationError) {
        /*
         * STAFF_CREATE_RACE_RECOVERY_V1
         * Concurrent requests with the same operation UUID.
         */
        if (
          staffCreateRequestId &&
          stationError.code === "23505"
        ) {
          const {
            data: concurrentStation,
            error: concurrentLookupError,
          } = await supabase
            .from("stations")
            .select(
              "id,name,address,city,phone,directions,services,photo_url,gallery,ownership_status,created_at,created_by_user_id,staff_create_completed_at"
            )
            .eq(
              "staff_create_request_id",
              staffCreateRequestId
            )
            .maybeSingle();

          if (
            !concurrentLookupError &&
            concurrentStation &&
            concurrentStation.created_by_user_id === user.id
          ) {
            if (concurrentStation.staff_create_completed_at) {
              return res.status(200).json({
                ok: true,
                recovered: true,
                listing: {
                  id: concurrentStation.id,
                  name: concurrentStation.name,
                  address: concurrentStation.address,
                  city: concurrentStation.city,
                  phone: concurrentStation.phone,
                  directions: concurrentStation.directions || [],
                  services: concurrentStation.services || [],
                  photoUrl: concurrentStation.photo_url || null,
                  gallery: concurrentStation.gallery || [],
                  ownershipStatus: concurrentStation.ownership_status,
                  createdAt: concurrentStation.created_at,
                },
              });
            }

            return res.status(202).json({
              ok: false,
              pendingVerification: true,
              listing: {
                id: concurrentStation.id,
                name: concurrentStation.name,
                address: concurrentStation.address,
              },
            });
          }
        }


        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_CREATE_STATION_ERROR]",
          JSON.stringify({
            code:
              stationError.code ||
              null,
            message:
              stationError.message ||
              null,
            details:
              stationError.details ||
              null,
            hint:
              stationError.hint ||
              null,
          })
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CREATE_FAILED",
        });
      }

      if (
        stationServiceTemplates.length
      ) {
        const stationServiceRows =
          stationServiceTemplates.map(
            (item) => ({
              id:
                `${station.id}_${item.serviceId}`,

              station_id:
                station.id,

              service_id:
                item.serviceId,

              title:
                item.title,

              direction:
                item.direction,
            })
          );

        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "station_services_start",
          {
            serviceCount:
              stationServiceTemplates.length,
          }
        );

        if (leaseGuardV3561N1) await leaseGuardV3561N1("services_upsert");

        const {
          error:
            servicesSaveError,
        } = await supabase
          .from(
            "station_services"
          )
          .upsert(
            stationServiceRows
          );

        markStaffBusinessListingCreateDiagnostic(
          diagnosticRequestId,
          diagnosticStartedAt,
          "station_services_done",
          {
            hasError:
              Boolean(
                servicesSaveError
              ),
          }
        );

        if (
          servicesSaveError
        ) {
          console.error(
            "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_SERVICES_SAVE_ERROR]",
            {
              stationId:
                station.id,

              userId:
                user.id,

              code:
                servicesSaveError
                  .code ||
                null,

              message:
                servicesSaveError
                  .message ||
                null,
            }
          );

          if (leaseGuardV3561N1) await leaseGuardV3561N1("station_cleanup");

          const {
            error:
              cleanupError,
          } = await supabase
            .from("stations")
            .delete()
            .eq(
              "id",
              station.id
            )
            .is(
              "owner_id",
              null
            )
            .eq(
              "created_source",
              "autodear_staff"
            )
            .eq(
              "ownership_status",
              "unclaimed"
            );

          if (
            cleanupError
          ) {
            console.error(
              "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_SERVICES_CLEANUP_ERROR]",
              cleanupError
            );
          }

          return res.status(500).json({
            ok: false,

            error:
              "BUSINESS_SERVICES_SAVE_FAILED",
          });
        }
      }


      /*
       * STAFF_CREATE_NO_CLAIM_CODE_V1
       *
       * Staff-created business cards are published ownerless.
       * Ownership confirmation starts only when a business user
       * explicitly opens "Это мой бизнес" and creates a claim request.
       *
       * No confirmation code is generated at card creation time.
       */
      /*
       * STAFF_CREATE_COMPLETION_V1
       * Mark completed only after station services are saved.
       */
      if (staffCreateRequestId) {
        // AUTODEAR_STAFF_CREATE_COMPLETION_VERIFY_V35_54H
        // Never report success without a confirmed database row.
        if (leaseGuardV3561N1) await leaseGuardV3561N1("station_completion");

        const {
          data: completedStation,
          error: completionError,
        } = await supabase
          .from("stations")
          .update({
            staff_create_completed_at: new Date().toISOString(),
          })
          .eq("id", station.id)
          .eq("staff_create_request_id", staffCreateRequestId)
          .eq("created_by_user_id", user.id)
          .select("id,staff_create_completed_at")
          .maybeSingle();

        if (
          completionError ||
          completedStation?.id !== station.id ||
          !completedStation?.staff_create_completed_at
        ) {
          console.error(
            "[AUTODEAR][STAFF_CREATE][COMPLETION_ERROR]",
            completionError
          );

          return res.status(503).json({
            ok: false,
            error: "STAFF_CREATE_COMPLETION_UNCONFIRMED",
            pendingVerification: true,
          });
        }
      }


      // V35.61D: station completion is already verified above.
      // Queue status is synchronized without misreporting a
      // successful station insert as a failed creation.
      if (staffCreateRequestId) {
        const { error: queueCompletionError } = await supabase
          .from("staff_service_create_requests")
          .update({
            status: "completed",
            station_id: station.id,
            completed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            last_error: null,
          })
          .eq("request_id", staffCreateRequestId)
          .eq("created_by_user_id", user.id);

        if (queueCompletionError) {
          console.error(
            "[AUTODEAR][STAFF_QUEUE][COMPLETION_SYNC_FAILED]",
            queueCompletionError.code
          );
        }
      }

      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "success",
        {
          stationCreated:
            true,
        }
      );

      return res.status(201).json({
        ok: true,

        listing: {
          id:
            station.id,

          name:
            station.name,

          address:
            station.address,

          city:
            station.city,

          phone:
            station.phone,

          directions:
            Array.isArray(
              station.directions
            )
              ? station.directions
              : [],

          services:
            Array.isArray(
              station.services
            )
              ? station.services
              : [],

          photoUrl:
            station.photo_url ||
            null,

          gallery:
            Array.isArray(
              station.gallery
            )
              ? station.gallery
              : [],
          ownershipStatus:
            station.ownership_status,

          createdAt:
            station.created_at,
        },

      });
    } catch (error) {
      markStaffBusinessListingCreateDiagnostic(
        diagnosticRequestId,
        diagnosticStartedAt,
        "fatal",
        {
          error:
            String(
              error?.message ||
              error ||
              "UNKNOWN"
            ).slice(
              0,
              160
            ),
        }
      );

      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_CREATE_FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "BUSINESS_LISTING_CREATE_FATAL",
      });
    }
}

// AUTODEAR_STAFF_QUEUE_WORKER_V3561F2
// HTTP confirms only a durable queue receipt, never station publication.
// The payload is processed with the legacy validation and station-services logic.
app.post("/api/business-directory/staff/listings", async (req, res) => {
  // AUTODEAR_STAFF_QUEUE_ROLLOUT_V3561R
  // Default OFF: preserve the existing synchronous API for old clients.
  // AUTODEAR_STAFF_QUEUE_SELECTIVE_V3561X
  // Only explicitly opted-in DEV clients use the durable queue.
  // Existing clients keep the original synchronous response.
  const queueRequested =
    req.get("X-AUTODEAR-STAFF-QUEUE") === "v3561";

  if (
    process.env.STAFF_SERVICE_QUEUE_V3561_ENABLED !== "true" ||
    !queueRequested
  ) {
    return processStaffListingQueueV3561F2(req, res);
  }
  try {
    if (!supabase) return res.status(503).json({ ok: false, error: "SUPABASE_NOT_CONFIGURED" });
    const { user } = await requireBusinessDirectoryStaffUser(req);
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const requestId = String(body.requestId || "").trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      return res.status(400).json({ ok: false, error: "STAFF_CREATE_REQUEST_ID_INVALID" });
    }
    const encoded = JSON.stringify(body);
    if (encoded.length > 250000) return res.status(413).json({ok:false,error:"STAFF_CREATE_PAYLOAD_TOO_LARGE"});
    const {data: existing, error: lookupError} = await supabase.from("staff_service_create_requests")
      .select("created_by_user_id,status,payload,station_id")
      .eq("request_id",requestId).maybeSingle();
    if (lookupError) return res.status(503).json({ok:false,error:"STAFF_QUEUE_UNAVAILABLE"});
    if (existing) {
      if (existing.created_by_user_id !== user.id || JSON.stringify(existing.payload) !== encoded) {
        // JSONB may reorder keys. Compare parsed data canonically instead.
        if (existing.created_by_user_id !== user.id ||
            stableStaffPayloadV3561F2(existing.payload) !== stableStaffPayloadV3561F2(body)) {
          return res.status(409).json({ok:false,error:"STAFF_CREATE_REQUEST_CONFLICT"});
        }
      }
      if (existing.status === "failed") {
        return res.status(409).json({ok:false,error:"STAFF_CREATE_FAILED",requestId});
      }
      return res.status(202).json({ok:true,accepted:true,requestSaved:true,
        status:existing.status,requestId,pendingVerification:existing.status!=="completed"});
    }
    const { error: insertError } = await supabase.from("staff_service_create_requests").insert({
      request_id:requestId,created_by_user_id:user.id,payload:body,status:"submitted"
    });
    if (insertError) {
      // Concurrent identical insert: GET result with same ID, avoid creating twice.
      if (insertError.code === "23505") {
        const {data: concurrent} = await supabase.from("staff_service_create_requests")
          .select("created_by_user_id,payload,status").eq("request_id",requestId).maybeSingle();
        if (concurrent?.created_by_user_id === user.id &&
            stableStaffPayloadV3561F2(concurrent.payload) === stableStaffPayloadV3561F2(body)) {
          return res.status(202).json({ok:true,accepted:true,requestSaved:true,status:concurrent.status,requestId});
        }
        return res.status(409).json({ok:false,error:"STAFF_CREATE_REQUEST_CONFLICT"});
      }
      console.error("[AUTODEAR][STAFF_QUEUE][RECEIPT_ERROR]", insertError.code || "UNKNOWN");
      return res.status(503).json({ok:false,error:"STAFF_QUEUE_SAVE_FAILED"});
    }
    console.log("[AUTODEAR][STAFF_QUEUE][ACCEPTED]", {requestSuffix:requestId.slice(-8)});
    return res.status(202).json({ok:true,accepted:true,requestSaved:true,status:"submitted",requestId});
  } catch (error) {
    const status = Number(error?.statusCode || error?.status || 500);
    return res.status(status === 401 || status === 403 ? status : 500).json({
      ok:false,error:status===401||status===403?"STAFF_UNAUTHORIZED":"STAFF_QUEUE_ACCEPT_FAILED"
    });
  }
});

function stableStaffPayloadV3561F2(value) {
  if (Array.isArray(value)) return "[" + value.map(stableStaffPayloadV3561F2).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(k =>
    JSON.stringify(k) + ":" + stableStaffPayloadV3561F2(value[k])).join(",") + "}";
  return JSON.stringify(value);
}


// AUTODEAR_STAFF_QUEUE_RECONCILE_V3561H1
// Reconcile ONLY the station created for this exact request and staff user.
// Never insert a second station; never trust client-reported completion.
async function reconcileStaffQueueStationV3561H1(requestId, userId) {
  const {data: station, error: stationError} = await supabase
    .from("stations")
    .select("id,services,staff_create_completed_at,created_source,owner_id,ownership_status,is_active,status")
    .eq("staff_create_request_id",requestId)
    .eq("created_by_user_id",userId)
    .maybeSingle();

  if (stationError || !station) return null;

  if (station.created_source !== "autodear_staff" ||
      station.owner_id != null ||
      station.ownership_status !== "unclaimed" ||
      station.is_active !== true ||
      station.status !== "active") return null;

  const expected = station.services;
  if (!Array.isArray(expected) || expected.length > 100 ||
      !expected.every(v => typeof v === "string" && v.trim().length > 0)) {
    return null;
  }

  const {data: rows, error: servicesError} = await supabase
    .from("station_services")
    .select("title")
    .eq("station_id",station.id)
    .limit(101);

  if (servicesError || !Array.isArray(rows)) return null;

  const normalize = v => String(v || "").trim();
  const expectedTitles = expected.map(normalize).sort();
  const actualTitles = rows.map(r => normalize(r.title)).sort();

  if (expectedTitles.length !== actualTitles.length ||
      !expectedTitles.every((title,i) =>
        title && title === actualTitles[i])) return null;

  if (station.staff_create_completed_at) return station.id;

  const {data: completed, error: completionError} = await supabase
    .from("stations")
    .update({staff_create_completed_at:new Date().toISOString()})
    .eq("id",station.id)
    .eq("staff_create_request_id",requestId)
    .eq("created_by_user_id",userId)
    .eq("created_source","autodear_staff")
    .eq("ownership_status","unclaimed")
    .eq("is_active",true)
    .eq("status","active")
    .is("owner_id",null)
    .is("staff_create_completed_at",null)
    .select("id,staff_create_completed_at")
    .maybeSingle();

  if (!completionError && completed?.staff_create_completed_at) {
    return completed.id;
  }

  // Another worker might have finished concurrently. Read, never guess.
  const {data: concurrent, error: readError} = await supabase
    .from("stations")
    .select("id,staff_create_completed_at")
    .eq("id",station.id)
    .eq("staff_create_request_id",requestId)
    .eq("created_by_user_id",userId)
    .maybeSingle();

  return !readError && concurrent?.staff_create_completed_at
    ? concurrent.id : null;
}

let staffWorkerBusyV3561F2 = false;
async function tickStaffQueueV3561F2() {
  if (staffWorkerBusyV3561F2 || !supabase) return;
  staffWorkerBusyV3561F2 = true;
  let claim = null;
  try {
    // AUTODEAR_STAFF_QUEUE_RECOVERY_V3561J1
    // Recover confirmed partial stations independently of the 24h lease.
    // Never insert stations or services during this recovery pass.
    const {data: partialRows, error: partialReadError} = await supabase
      .from("staff_service_create_requests")
      .select("request_id,created_by_user_id,attempts")
      .eq("status","processing")
      .eq("last_error","PARTIAL_STATION_REQUIRES_RECONCILIATION")
      .order("updated_at",{ascending:true})
      .limit(10);

    if (partialReadError) {
      console.error("[AUTODEAR][STAFF_QUEUE][PARTIAL_READ_ERROR]",
        partialReadError.code || "UNKNOWN");
    } else {
      for (const pending of partialRows || []) {
        try {
          const stationId = await reconcileStaffQueueStationV3561H1(
            pending.request_id,
            pending.created_by_user_id
          );

          if (!stationId) continue;

          const {data: updated, error: updateError} = await supabase
            .from("staff_service_create_requests")
            .update({
              status:"completed",
              station_id:stationId,
              last_error:null,
              locked_until:null,
              completed_at:new Date().toISOString(),
              updated_at:new Date().toISOString()
            })
            .eq("request_id",pending.request_id)
            .eq("created_by_user_id",pending.created_by_user_id)
            .eq("status","processing")
            .eq("attempts",pending.attempts)
            .eq("last_error","PARTIAL_STATION_REQUIRES_RECONCILIATION")
            .select("request_id")
            .maybeSingle();

          if (updateError) {
            console.error("[AUTODEAR][STAFF_QUEUE][RECOVERY_UPDATE_ERROR]",
              updateError.code || "UNKNOWN");
          } else if (updated?.request_id) {
            console.log("[AUTODEAR][STAFF_QUEUE][RECOVERED]",{
              requestSuffix:pending.request_id.slice(-8)
            });
          }
        } catch (recoveryError) {
          console.error("[AUTODEAR][STAFF_QUEUE][RECOVERY_ERROR]",
            String(recoveryError?.message || recoveryError).slice(0,120));
        }
      }
    }

    // AUTODEAR_QUEUE_FINALIZATION_V3561L
    const {data: finalizedCount, error: finalizeError} =
      await supabase.rpc("finalize_exhausted_staff_create_requests");

    if (finalizeError) {
      console.error(
        "[AUTODEAR][STAFF_QUEUE][FINALIZE_ERROR]",
        finalizeError.code || "UNKNOWN"
      );
    } else if (Number(finalizedCount) > 0) {
      console.log(
        "[AUTODEAR][STAFF_QUEUE][EXHAUSTED_FINALIZED]",
        finalizedCount
      );
    }

    const {data, error} = await supabase.rpc("claim_staff_service_create_request");
    if (error) {console.error("[AUTODEAR][STAFF_QUEUE][CLAIM_ERROR]",error.code||"UNKNOWN");return;}
    claim = Array.isArray(data) ? data[0] : null;
    if (!claim) return;
    const id=claim.claimed_request_id, userId=claim.claimed_created_by_user_id;
    const payload=claim.claimed_payload, attempt=claim.claimed_attempts;
    if (!id || !userId || !payload || payload.requestId !== id) {
      await supabase.from("staff_service_create_requests").update({status:"failed",last_error:"INVALID_PERSISTED_PAYLOAD",locked_until:null,updated_at:new Date().toISOString()}).eq("request_id",id);
      return;
    }
    console.log("[AUTODEAR][STAFF_QUEUE][PROCESS]",{requestSuffix:id.slice(-8),attempt});
    // Lease heartbeat prevents re-claiming a request while a live worker is processing.
    // AUTODEAR_STAFF_LEASE_LOSS_V3561P
    let leaseLostV3561N1 = false;
    let heartbeatBusy=false;
    const heartbeat=setInterval(async()=>{
      if (heartbeatBusy) return;
      heartbeatBusy=true;
      try {
        const {data: renewed, error: renewError} = await supabase
          .from("staff_service_create_requests")
          .update({
            locked_until:new Date(Date.now()+180000).toISOString(),
            updated_at:new Date().toISOString()
          })
          .eq("request_id",id)
          .eq("status","processing")
          .eq("attempts",attempt)
          .gt("locked_until",new Date().toISOString())
          .select("request_id")
          .maybeSingle();

        if (renewError || !renewed?.request_id) {
          leaseLostV3561N1 = true;
          console.error("[AUTODEAR][STAFF_QUEUE][LEASE_RENEW_FAILED]",{
            requestSuffix:id.slice(-8),
            attempt,
            code:renewError?.code || "LEASE_NOT_OWNED"
          });
        }
      } catch (heartbeatError) {
        leaseLostV3561N1 = true;
        console.error("[AUTODEAR][STAFF_QUEUE][LEASE_RENEW_EXCEPTION]",
          String(heartbeatError?.message || heartbeatError).slice(0,120));
      } finally {
        heartbeatBusy=false;
      }
    },45000);
    try {
      const captured={status:200,payload:null};
      const fakeRes={statusCode:200,on:()=>fakeRes,status(code){this.statusCode=code;return this;},json(data){captured.status=this.statusCode;captured.payload=data;return data;}};
      // V35.61N1: fail closed if the lease is expired,
      // replaced by another worker, or cannot be verified.
      const verifyLeaseV3561N1 = async (stage) => {
        if (leaseLostV3561N1) {
          throw new Error("STAFF_QUEUE_LEASE_LOST");
        }

        const {data: current, error: leaseError} = await supabase
          .from("staff_service_create_requests")
          .select("request_id")
          .eq("request_id",id)
          .eq("created_by_user_id",userId)
          .eq("status","processing")
          .eq("attempts",attempt)
          .gt("locked_until",new Date().toISOString())
          .maybeSingle();

        if (leaseError || current?.request_id !== id) {
          leaseLostV3561N1 = true;
          console.error("[AUTODEAR][STAFF_QUEUE][LEASE_LOST]",{
            requestSuffix:id.slice(-8),
            stage,
            attempt
          });
          throw new Error("STAFF_QUEUE_LEASE_LOST");
        }
      };

      await verifyLeaseV3561N1("start");

      await processStaffListingQueueV3561F2(
        {body:payload},
        fakeRes,
        {id:userId},
        verifyLeaseV3561N1
      );
      const result=captured.payload || {};
      let completed=Boolean((captured.status===201 || captured.status===200) && result.ok===true && result.listing?.id);
      let stationId=completed?result.listing.id:null;

      // V35.61H1: a timed-out completion can leave a valid station.
      // Verify it and its services before any retry or failed status.
      await verifyLeaseV3561N1("before_reconciliation");

      if (!completed) {
        const recoveredId = await reconcileStaffQueueStationV3561H1(id,userId);
        if (recoveredId) {
          completed=true;
          stationId=recoveredId;
          console.log("[AUTODEAR][STAFF_QUEUE][RECONCILED]",{
            requestSuffix:id.slice(-8)
          });
        }
      }
      if (!completed && captured.status===202) {
        // A station can exist while completion timestamp is missing.
        // Never create a second station. Leave for explicit reconciliation.
        console.warn("[AUTODEAR][STAFF_QUEUE][PARTIAL_STATION]",{requestSuffix:id.slice(-8)});
      }
      // AUTODEAR_QUEUE_PARTIAL_GUARD_V3561I
      // A station that already exists must never be classified
      // as a failed creation merely because completion is pending.
      if (!completed) {
        const {data: existingStation, error: existingError} =
          await supabase.from("stations")
            .select("id,staff_create_completed_at")
            .eq("staff_create_request_id",id)
            .eq("created_by_user_id",userId)
            .maybeSingle();

        if (existingError) {
          throw new Error("STAFF_QUEUE_STATION_RECHECK_FAILED");
        }

        if (existingStation?.id) {
          const recovered = await reconcileStaffQueueStationV3561H1(id,userId);
          if (recovered) {
            completed = true;
            stationId = recovered;
          } else {
            console.warn("[AUTODEAR][STAFF_QUEUE][PARTIAL_REQUIRES_REVIEW]",{
              requestSuffix:id.slice(-8)
            });
            await verifyLeaseV3561N1("before_partial_status");
            await supabase.from("staff_service_create_requests")
              .update({
                status:"processing",
                last_error:"PARTIAL_STATION_REQUIRES_RECONCILIATION",
                locked_until:new Date(Date.now()+86400000).toISOString(),
                updated_at:new Date().toISOString()
              })
              .eq("request_id",id)
              .eq("created_by_user_id",userId)
              .eq("status","processing")
              .eq("attempts",attempt);
            return;
          }
        }
      }

      await verifyLeaseV3561N1("before_final_status");

      if (completed) {
        await supabase.from("staff_service_create_requests").update({status:"completed",station_id:stationId,
          completed_at:new Date().toISOString(),locked_until:null,last_error:null,updated_at:new Date().toISOString()})
          .eq("request_id",id).eq("created_by_user_id",userId)
          .eq("status","processing").eq("attempts",attempt)
          .gt("locked_until",new Date().toISOString());
      } else {
        const permanent = captured.status>=400 && captured.status<500 && captured.status!==409 ? true
          : captured.status===409 && result.error!=="STAFF_CREATE_RESULT_UNAVAILABLE";
        const terminal=permanent || attempt>=5;
        await supabase.from("staff_service_create_requests").update({status:terminal?"failed":"submitted",
          locked_until:null,last_error:String(result.error||"PROCESSING_NOT_CONFIRMED").slice(0,120),updated_at:new Date().toISOString()})
          .eq("request_id",id).eq("created_by_user_id",userId)
          .eq("status","processing").eq("attempts",attempt)
          .gt("locked_until",new Date().toISOString());
      }
      console.log("[AUTODEAR][STAFF_QUEUE][RESULT]",{requestSuffix:id.slice(-8),http:captured.status,completed});
    } finally {clearInterval(heartbeat);}
  } catch (error) {
    console.error("[AUTODEAR][STAFF_QUEUE][WORKER_ERROR]",String(error?.message||error).slice(0,120));
    if (claim?.claimed_request_id && !(
      String(error?.message || error).includes("STAFF_QUEUE_LEASE_LOST")
    )) {
      const terminal=claim.claimed_attempts>=5;
      await supabase.from("staff_service_create_requests").update({status:terminal?"failed":"submitted",
        locked_until:null,last_error:"WORKER_EXCEPTION",updated_at:new Date().toISOString()})
        .eq("request_id",claim.claimed_request_id)
        .eq("status","processing")
        .eq("attempts",claim.claimed_attempts)
        .gt("locked_until",new Date().toISOString());
    }
  } finally {staffWorkerBusyV3561F2=false;}
}

// Retry the durable queue; tick starts only after the server is listening.
function startStaffQueueWorkerV3561F2() {
  setInterval(() => { void tickStaffQueueV3561F2(); }, 15000);
  void tickStaffQueueV3561F2();
}


/*
 * TEMPORARY STAFF CREATE DIAGNOSTIC.
 *
 * IMPORTANT:
 * This endpoint is intentionally unauthenticated and read-only.
 *
 * It exposes only technical stage/timing information needed
 * to diagnose the staff listing creation timeout.
 *
 * Remove after the release blocker is diagnosed.
 */
// AUTODEAR_STAFF_DIAGNOSTIC_HISTORY_V3560E
// Authenticated director/staff diagnostics; never expose forms or tokens.
app.get(
  "/api/business-directory/staff/listings/diagnostics/history",
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      await requireBusinessDirectoryStaffUser(req);

      const history = Array.from(
        staffCreateDiagnosticsV3560E.values()
      ).reverse();

      return res.json({
        ok: true,
        count: history.length,
        diagnostics: history
      });
    } catch (error) {
      const code = Number(error?.status || error?.statusCode);
      return res.status(code === 403 ? 403 : 401).json({
        ok: false,
        error: "STAFF_DIAGNOSTICS_UNAUTHORIZED"
      });
    }
  }
);

app.get(
  "/api/business-directory/staff/listings/diagnostics/latest",
  (req, res) => {
    res.set(
      "Cache-Control",
      "no-store, no-cache, must-revalidate"
    );

    return res.json({
      ok: true,
      diagnostic:
        latestStaffBusinessListingCreateDiagnostic,
    });
  }
);

/*
 * Delete an AUTODEAR staff-created listing
 * only while it is still completely unclaimed.
 *
 * This route must never become a generic station delete.
 */
app.delete(
  "/api/business-directory/staff/listings/:stationId",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      await requireBusinessDirectoryStaffUser(
        req
      );

      const stationId =
        String(
          req.params
            ?.stationId ||
          ""
        ).trim();

      if (!stationId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_ID_REQUIRED",
          message:
            "Не указан ID карточки.",
        });
      }


      /*
       * Сначала читаем карточку.
       * Никаких удалений до проверки владения.
       */
      const {
        data: station,
        error: stationError,
      } =
        await supabase
          .from(
            "stations"
          )
          .select(
            [
              "id",
              "owner_id",
              "name",
              "photo_url",
              "created_source",
              "ownership_status",
              "claimed_by_user_id",
            ].join(",")
          )
          .eq(
            "id",
            stationId
          )
          .maybeSingle();

      if (stationError) {
        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DELETE_LOOKUP_ERROR]",
          {
            stationId,

            code:
              stationError
                .code ||
              null,

            message:
              stationError
                .message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_DELETE_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_LISTING_NOT_FOUND",
          message:
            "Карточка уже удалена или не существует.",
        });
      }


      const canDelete =
        !station.owner_id &&
        String(
          station
            .created_source ||
          ""
        ) ===
          "autodear_staff" &&
        String(
          station
            .ownership_status ||
          ""
        ) ===
          "unclaimed" &&
        !station
          .claimed_by_user_id;

      if (!canDelete) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_LISTING_DELETE_NOT_ALLOWED",
          message:
            "Эту карточку уже нельзя удалить как служебную: у неё появился владелец или началась процедура передачи.",
        });
      }


      /*
       * Запоминаем только staff-фото.
       *
       * После успешного DELETE попробуем удалить
       * соответствующий объект из Storage.
       * Ошибка удаления фото не должна возвращать
       * удалённую station обратно.
       */
      let staffPhotoPath =
        null;

      const photoUrl =
        String(
          station
            .photo_url ||
          ""
        ).trim();

      if (photoUrl) {
        try {
          const parsed =
            new URL(
              photoUrl
            );

          const marker =
            "/storage/v1/object/public/business-photos/";

          const markerIndex =
            parsed.pathname.indexOf(
              marker
            );

          if (
            markerIndex >=
            0
          ) {
            const encodedPath =
              parsed.pathname.slice(
                markerIndex +
                  marker.length
              );

            const decodedPath =
              decodeURIComponent(
                encodedPath
              )
                .replace(
                  /^\/+/,
                  ""
                );

            /*
             * Не удаляем произвольное бизнес-фото.
             * Только фотографии, которые создал
             * именно staff-flow.
             */
            if (
              decodedPath.includes(
                "/staff_directory_"
              )
            ) {
              staffPhotoPath =
                decodedPath;
            }
          }
        } catch {}
      }


      const {
        data:
          deletedStation,
        error:
          deleteError,
      } =
        await supabase
          .from(
            "stations"
          )
          .delete()
          .eq(
            "id",
            stationId
          )
          .is(
            "owner_id",
            null
          )
          .eq(
            "created_source",
            "autodear_staff"
          )
          .eq(
            "ownership_status",
            "unclaimed"
          )
          .is(
            "claimed_by_user_id",
            null
          )
          .select(
            "id"
          )
          .maybeSingle();

      if (deleteError) {
        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DELETE_ERROR]",
          {
            stationId,

            code:
              deleteError
                .code ||
              null,

            message:
              deleteError
                .message ||
              null,
          }
        );

        /*
         * FK restrict — значит карточка уже участвует
         * в рабочих данных. Ничего принудительно
         * каскадом не уничтожаем.
         */
        if (
          String(
            deleteError
              .code ||
            ""
          ) ===
          "23503"
        ) {
          return res.status(409).json({
            ok: false,
            error:
              "BUSINESS_LISTING_DELETE_BLOCKED",
            message:
              "Карточка уже связана с рабочими данными AUTODEAR и не может быть удалена автоматически.",
          });
        }

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_DELETE_FAILED",
          message:
            deleteError
              .message ||
            "Не удалось удалить карточку.",
        });
      }

      if (!deletedStation?.id) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_LISTING_DELETE_STATE_CHANGED",
          message:
            "Статус карточки изменился. Удаление отменено.",
        });
      }


      let photoRemoved =
        false;

      if (staffPhotoPath) {
        const {
          error:
            photoDeleteError,
        } =
          await supabase
            .storage
            .from(
              "business-photos"
            )
            .remove([
              staffPhotoPath,
            ]);

        if (
          photoDeleteError
        ) {
          console.warn(
            "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DELETE_PHOTO_WARNING]",
            {
              stationId,

              path:
                staffPhotoPath,

              message:
                photoDeleteError
                  .message ||
                null,
            }
          );
        } else {
          photoRemoved =
            true;
        }
      }


      console.log(
        "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DELETE_OK]",
        {
          stationId,
          name:
            station.name ||
            null,

          photoRemoved,
        }
      );

      return res.json({
        ok: true,

        deleted:
          true,

        stationId,

        photoRemoved,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][STAFF_DELETE_FATAL]",
        {
          status,

          message:
            error?.message ||
            String(
              error
            ),
        }
      );

      return res
        .status(
          status
        )
        .json({
          ok: false,

          error:
            error?.message ||
            "BUSINESS_LISTING_DELETE_FATAL",
        });
    }
  }
);


/*
 * STAFF_SERVICE_MANAGEMENT_V1
 *
 * Директорское управление всеми сервисными карточками.
 *
 * Возможности:
 * - получить весь список stations;
 * - искать владельцев бизнес-аккаунтов;
 * - передать существующую карточку другому владельцу;
 * - удалить сервис из публичного каталога без уничтожения
 *   самой карточки и связанных исторических данных.
 *
 * ВАЖНО:
 * существующий claim-flow НЕ изменяем.
 * Передача директором — отдельная доверенная операция.
 */

function getStaffServiceManagementDb() {
  if (!supabaseServiceRole) {
    const error = new Error(
      "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED"
    );

    error.statusCode = 503;

    throw error;
  }

  return supabaseServiceRole;
}


/*
 * STAFF_SERVICE_MANAGEMENT_LIST_V1
 *
 * Возвращает все stations, включая временно отключённые.
 * Это принципиально: директор должен видеть и старые/закрытые
 * сервисы, чтобы иметь возможность ими управлять.
 */
app.get(
  "/api/business-directory/staff/services",
  async (req, res) => {
    // AUTODEAR_STAFF_SERVICES_ENTRY_V3562M
    const routeStartedV3562M = Date.now();

    console.log("[AUTODEAR][STAFF_SERVICES_TRACE][ENTER]", {
      method: req.method,
      hasAuthorization: Boolean(req.headers.authorization),
      // AUTODEAR_STAFF_TRACE_ID_V3562R
      traceId: String(req.headers["x-autodear-trace"] || "")
        .slice(0, 80) || null,
    });

    res.once("finish", () => {
      console.log("[AUTODEAR][STAFF_SERVICES_TRACE][FINISH]", {
        traceId: String(req.headers["x-autodear-trace"] || "")
          .slice(0, 80) || null,
        status: res.statusCode,
        elapsedMs: Date.now() - routeStartedV3562M,
      });
    });

    try {
      // AUTODEAR_STAFF_SERVICES_TIMING_V3562H
      const staffPerfStartV3562H = Date.now();
      await requireBusinessDirectoryStaffUser(req);
      console.log("[AUTODEAR][STAFF_SERVICES_PERF][AUTH_MS]",
        Date.now() - staffPerfStartV3562H);

      const db =
        getStaffServiceManagementDb();

      const rawPage =
        Number(
          req.query?.page || 1
        );

      const rawLimit =
        Number(
          req.query?.limit || 50
        );

      const page =
        Number.isFinite(rawPage)
          ? Math.max(
              1,
              Math.min(
                10000,
                Math.floor(rawPage)
              )
            )
          : 1;

      const limit =
        Number.isFinite(rawLimit)
          ? Math.max(
              1,
              Math.min(
                100,
                Math.floor(rawLimit)
              )
            )
          : 50;

      const offset =
        (page - 1) * limit;

      const query =
        String(
          req.query?.q ||
          ""
        )
          .trim()
          .slice(
            0,
            100
          );

      /*
       * Поисковая строка используется
       * внутри PostgREST .or().
       *
       * Убираем управляющие символы
       * и wildcard-символы, чтобы клиент
       * не мог изменить структуру фильтра.
       */
      const safeQuery =
        query
          .replace(
            /[\\%_,()]/g,
            " "
          )
          .replace(
            /\s+/g,
            " "
          )
          .trim();

      /*
       * Если поиск идёт по владельцу,
       * сначала находим бизнес-профили,
       * затем добавляем их id в фильтр stations.
       *
       * Важно:
       * поиск по названию/адресу/телефону
       * продолжает работать независимо
       * от наличия владельца.
       */
      let ownerSearchIds = [];

      if (safeQuery) {
        const {
          data: matchedOwners,
          error: ownerSearchError,
        } = await db
          .from("profiles")
          .select(
            "id,auth_user_id"
          )
          .eq(
            "role",
            "business"
          )
          .or(
            [
              `name.ilike.%${safeQuery}%`,
              `email.ilike.%${safeQuery}%`,
              `phone.ilike.%${safeQuery}%`,
            ].join(",")
          )
          .limit(200);

        if (ownerSearchError) {
          console.error(
            "[AUTODEAR][STAFF_SERVICE_MANAGEMENT][OWNER_SEARCH_ERROR]",
            ownerSearchError
          );

          return res.status(500).json({
            ok: false,
            error:
              "STAFF_SERVICES_OWNER_SEARCH_FAILED",
          });
        }

        ownerSearchIds =
          [
            ...new Set(
              (
                Array.isArray(
                  matchedOwners
                )
                  ? matchedOwners
                  : []
              )
                .flatMap(
                  (profile) => [
                    profile?.auth_user_id,
                    profile?.id,
                  ]
                )
                .map(
                  (value) =>
                    String(
                      value ||
                      ""
                    ).trim()
                )
                .filter(Boolean)
            ),
          ];
      }

      const staffQueryStartV3562H = Date.now();
      let request =
        db
          .from("stations")
          .select(
            [
              "id",
              "owner_id",
              "name",
              "address",
              "city",
              "phone",
              "photo_url",
              "description",
              "experience_years",
              "experience_qualifier",
              "created_source",
              "created_by_user_id",
              "ownership_status",
              "claimed_by_user_id",
              "claimed_at",
              "created_at",
              "is_active",
              "status",
            ].join(","),
            {
              count:
                "exact",
            }
          )
          .order(
            "name",
            {
              ascending: true,
              nullsFirst: false,
            }
          )
          .order(
            "id",
            {
              ascending: true,
              nullsFirst: false,
            }
          );

      if (safeQuery) {
        const filters = [
          `name.ilike.%${safeQuery}%`,
          `address.ilike.%${safeQuery}%`,
          `city.ilike.%${safeQuery}%`,
          `phone.ilike.%${safeQuery}%`,
        ];

        if (
          ownerSearchIds.length
        ) {
          filters.push(
            `owner_id.in.(${ownerSearchIds.join(",")})`
          );
        }

        request =
          request.or(
            filters.join(",")
          );
      }

            const staffServicesDbStartedAt =
        Date.now();

const {
        data: stations,
        error: stationsError,
        count: totalCount,
      } = await request.range(
        offset,
        offset + limit - 1
      );
      console.log("[AUTODEAR][STAFF_SERVICES_PERF][STATIONS_MS]",
        Date.now() - staffQueryStartV3562H);


      console.log(
        "[AUTODEAR][STAFF_SERVICE_MANAGEMENT][DB_TIMING]",
        JSON.stringify({
          ms:
            Date.now() -
            staffServicesDbStartedAt,

          page,
          limit,

          query:
            Boolean(
              safeQuery
            ),

          rows:
            Array.isArray(
              stations
            )
              ? stations.length
              : 0,

          totalCount:
            Number(
              totalCount || 0
            ),
        })
      );

      if (stationsError) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_MANAGEMENT][LIST_ERROR]",
          stationsError
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICES_LIST_FAILED",
        });
      }

      const rows =
        Array.isArray(stations)
          ? stations
          : [];

      /*
       * ВАЖНО:
       * Список владельцев НЕ загружаем здесь.
       *
       * Клиентский экран отдельно вызывает
       * /staff/service-owners после получения
       * основного каталога.
       *
       * Поэтому запросы profiles из критического
       * пути /staff/services убраны.
       *
       * ownerId при этом сохраняется в каждой
       * карточке и используется клиентом.
       */
      const profilesByKey = new Map();

      const result =
        rows.map(
          (station) => {
            const ownerId =
              String(
                station?.owner_id ||
                ""
              ).trim();

            const owner =
              ownerId
                ? (
                    profilesByKey.get(
                      ownerId
                    ) ||
                    null
                  )
                : null;

            const staffCreated =
              String(
                station?.created_source ||
                ""
              ).trim() ===
                "autodear_staff" ||
              Boolean(
                station?.created_by_user_id
              );

            return {
              id:
                station.id,

              name:
                station.name ||
                "",

              address:
                station.address ||
                "",

              city:
                station.city ||
                "",

              phone:
                station.phone ||
                "",

              photoUrl:
                station.photo_url ||
                null,
              description: station.description || "",
              experienceYears: station.experience_years ?? null,
              experienceMode: station.experience_qualifier || "exact",

              ownerId:
                ownerId ||
                null,

              /*
               * Оставляем старый
               * вложенный owner для
               * обратной совместимости.
               */
              owner:
                owner
                  ? {
                      id:
                        owner.id ||
                        null,

                      authUserId:
                        owner.auth_user_id ||
                        null,

                      name:
                        owner.name ||
                        "",

                      email:
                        owner.email ||
                        "",

                      phone:
                        owner.phone ||
                        "",

                      role:
                        owner.role ||
                        "",
                    }
                  : null,

              /*
               * И одновременно отдаём
               * плоские поля — экрану
               * больше не потребуется
               * загружать весь список
               * владельцев.
               */
              ownerName:
                owner?.name ||
                "",

              ownerEmail:
                owner?.email ||
                "",

              ownerPhone:
                owner?.phone ||
                "",

              createdSource:
                station.created_source ||
                null,

              createdByUserId:
                station.created_by_user_id ||
                null,

              ownershipStatus:
                station.ownership_status ||
                null,

              claimedByUserId:
                station.claimed_by_user_id ||
                null,

              claimedAt:
                station.claimed_at ||
                null,

              createdAt:
                station.created_at ||
                null,

              isActive:
                station.is_active !==
                false,

              status:
                station.status ||
                null,

              source:
                staffCreated
                  ? "staff"
                  : "owner",
            };
          }
        );

      const total =
        Number(
          totalCount || 0
        );

      console.log("[AUTODEAR][STAFF_SERVICES_PERF][TOTAL_MS]",
        Date.now() - staffPerfStartV3562H);
      return res.json({
        ok: true,

        services:
          result,

        count:
          result.length,

        total,

        page,

        limit,

        hasMore:
          offset +
            result.length <
          total,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][STAFF_SERVICE_MANAGEMENT][LIST_FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "STAFF_SERVICES_LIST_FATAL",
      });
    }
  }
);
/*
 * STAFF_SERVICE_OWNER_SEARCH_V1
 *
 * Только бизнес-аккаунты.
 * Директор выбирает существующий аккаунт,
 * а не вводит произвольный UUID.
 */
app.get(
  "/api/business-directory/staff/service-owners",
  async (req, res) => {
    try {
      await requireBusinessDirectoryStaffUser(req);

      const db =
        getStaffServiceManagementDb();

      const query =
        String(
          req.query?.q ||
          ""
        )
          .trim()
          .slice(
            0,
            100
          );

      let request =
        db
          .from("profiles")
          .select(
            "id,auth_user_id,name,email,phone,role"
          )
          .eq(
            "role",
            "business"
          )
          .order(
            "name",
            {
              ascending: true,
              nullsFirst: false,
            }
          )
          .limit(500);

      /*
       * Поиск выполняем по профилю.
       * Убираем управляющие символы PostgREST
       * из поисковой строки.
       */
      if (query) {
        const safeQuery =
          query
            .replace(
              /[%_(),]/g,
              " "
            )
            .replace(
              /\s+/g,
              " "
            )
            .trim();

        if (safeQuery) {
          request =
            request.or(
              [
                `name.ilike.%${safeQuery}%`,
                `email.ilike.%${safeQuery}%`,
                `phone.ilike.%${safeQuery}%`,
              ].join(",")
            );
        }
      }

      const {
        data,
        error,
      } = await request;

      if (error) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_OWNER_SEARCH][ERROR]",
          error
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICE_OWNER_SEARCH_FAILED",
        });
      }

      const owners =
        (
          Array.isArray(data)
            ? data
            : []
        ).map(
          (profile) => ({
            id:
              profile.id ||
              null,

            authUserId:
              profile.auth_user_id ||
              null,

            name:
              profile.name ||
              "",

            email:
              profile.email ||
              "",

            phone:
              profile.phone ||
              "",

            role:
              profile.role ||
              "business",
          })
        );

      return res.json({
        ok: true,
        owners,
        count:
          owners.length,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][STAFF_SERVICE_OWNER_SEARCH][FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "STAFF_SERVICE_OWNER_SEARCH_FATAL",
      });
    }
  }
);


/*
 * STAFF_SERVICE_TRANSFER_OWNER_V1
 *
 * Передача существующей карточки.
 *
 * НИЧЕГО не пересоздаём:
 * station.id остаётся тем же.
 *
 * Сохраняются:
 * - фотографии;
 * - услуги;
 * - график;
 * - адрес;
 * - отзывы;
 * - рейтинг;
 * - история;
 * - остальные поля карточки.
 *
 * Меняются только ownership-поля.
 */
app.post(
  "/api/business-directory/staff/services/:stationId/transfer",
  async (req, res) => {
    try {
      const staffUser =
        await requireBusinessDirectoryStaffUser(
          req
        );

      const db =
        getStaffServiceManagementDb();

      const stationId =
        String(
          req.params?.stationId ||
          ""
        ).trim();

      const targetUserId =
        String(
          req.body?.targetUserId ||
          req.body?.targetAuthUserId ||
          ""
        ).trim();

      if (!stationId) {
        return res.status(400).json({
          ok: false,
          error:
            "STAFF_SERVICE_ID_REQUIRED",
          message:
            "Не указан сервис.",
        });
      }

      if (!targetUserId) {
        return res.status(400).json({
          ok: false,
          error:
            "STAFF_SERVICE_TARGET_OWNER_REQUIRED",
          message:
            "Не выбран новый владелец.",
        });
      }

      /*
       * Защищаем запрос от подстановки
       * произвольного идентификатора.
       */
      const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

      if (!uuidPattern.test(targetUserId)) {
        return res.status(400).json({
          ok: false,
          error:
            "STAFF_SERVICE_TARGET_OWNER_INVALID",
          message:
            "Выбран некорректный аккаунт владельца.",
        });
      }

      const {
        data: station,
        error: stationError,
      } = await db
        .from("stations")
        .select(
          [
            "id",
            "name",
            "owner_id",
            "ownership_status",
            "claimed_by_user_id",
            "created_source",
            "created_by_user_id",
            "is_active",
          ].join(",")
        )
        .eq(
          "id",
          stationId
        )
        .maybeSingle();

      if (stationError) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_TRANSFER][STATION_LOOKUP_ERROR]",
          stationError
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICE_TRANSFER_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(404).json({
          ok: false,
          error:
            "STAFF_SERVICE_NOT_FOUND",
          message:
            "Сервис не найден.",
        });
      }

      /*
       * STAFF_SERVICE_TRANSFER_ELIGIBILITY_V2
       *
       * «Передать владельцу» предназначено
       * только для бесхозной карточки,
       * созданной директором.
       *
       * Уже принадлежащие карточки сюда
       * не попадают. Для них существует
       * отдельный будущий flow «Передать бизнес».
       */
      const eligibilityOwnerId =
        String(
          station?.owner_id ||
          ""
        ).trim();

      const ownershipStatus =
        String(
          station?.ownership_status ||
          ""
        )
          .trim()
          .toLowerCase();

      const createdSource =
        String(
          station?.created_source ||
          ""
        )
          .trim()
          .toLowerCase();

      const createdByUserId =
        String(
          station?.created_by_user_id ||
          ""
        ).trim();

      const staffCreated =
        createdSource ===
          "autodear_staff" ||
        Boolean(
          createdByUserId
        );

      if (
        eligibilityOwnerId ||
        ownershipStatus !==
          "unclaimed" ||
        !staffCreated
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "STAFF_SERVICE_TRANSFER_NOT_ALLOWED",
          message:
            "Передать владельцу можно только бесхозную карточку, созданную директором.",
        });
      }

      if (
        station.is_active ===
        false
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "STAFF_SERVICE_TRANSFER_INACTIVE",
          message:
            "Удалённый из каталога сервис сначала нужно восстановить.",
        });
      }

      /*
       * Находим именно бизнес-аккаунт.
       */
      const {
        data: targetProfile,
        error: targetProfileError,
      } = await db
        .from("profiles")
        .select(
          "id,auth_user_id,name,email,phone,role"
        )
        .or(
          `auth_user_id.eq.${targetUserId},id.eq.${targetUserId}`
        )
        .limit(1)
        .maybeSingle();

      if (targetProfileError) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_TRANSFER][TARGET_PROFILE_ERROR]",
          targetProfileError
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICE_TARGET_OWNER_LOOKUP_FAILED",
        });
      }

      if (
        !targetProfile ||
        String(
          targetProfile.role ||
          ""
        )
          .trim()
          .toLowerCase() !==
          "business"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "STAFF_SERVICE_TARGET_OWNER_NOT_BUSINESS",
          message:
            "Передать сервис можно только бизнес-аккаунту.",
        });
      }

      const targetOwnerId =
        String(
          targetProfile.auth_user_id ||
          targetProfile.id ||
          ""
        ).trim();

      if (!targetOwnerId) {
        return res.status(409).json({
          ok: false,
          error:
            "STAFF_SERVICE_TARGET_OWNER_ID_MISSING",
        });
      }

      const currentOwnerId =
        String(
          station.owner_id ||
          ""
        ).trim();

      if (
        currentOwnerId &&
        currentOwnerId ===
          targetOwnerId
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "STAFF_SERVICE_ALREADY_OWNED",
          message:
            "Этот аккаунт уже является владельцем сервиса.",
        });
      }

      /*
       * Одна UPDATE-операция.
       *
       * Карточка не пересоздаётся.
       * Все остальные поля stations остаются нетронутыми.
       */
      const {
        data: updatedStation,
        error: updateError,
      } = await db
        .from("stations")
        .update({
          owner_id:
            targetOwnerId,

          ownership_status:
            "claimed",

          claimed_by_user_id:
            targetOwnerId,

          claimed_at:
            new Date().toISOString(),

          /*
           * После явной передачи владельцу
           * онлайн-запись должна быть доступна.
           */
          online_booking_enabled:
            true,
        })
        .eq(
          "id",
          stationId
        )
        .select(
          [
            "id",
            "owner_id",
            "ownership_status",
            "claimed_by_user_id",
            "claimed_at",
            "online_booking_enabled",
          ].join(",")
        )
        .single();

      if (updateError) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_TRANSFER][UPDATE_ERROR]",
          {
            stationId,
            targetOwnerId,
            code:
              updateError.code ||
              null,
            message:
              updateError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICE_TRANSFER_FAILED",
          message:
            "Не удалось передать сервис.",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_SERVICE_TRANSFER][SUCCESS]",
        {
          stationId,
          staffUserId:
            staffUser?.id ||
            null,
          previousOwnerId:
            currentOwnerId ||
            null,
          newOwnerId:
            targetOwnerId,
        }
      );

      return res.json({
        ok: true,

        transferred:
          true,

        stationId,

        previousOwnerId:
          currentOwnerId ||
          null,

        owner: {
          id:
            targetProfile.id ||
            null,

          authUserId:
            targetProfile.auth_user_id ||
            targetOwnerId,

          name:
            targetProfile.name ||
            "",

          email:
            targetProfile.email ||
            "",

          phone:
            targetProfile.phone ||
            "",
        },

        listing:
          updatedStation ||
          null,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][STAFF_SERVICE_TRANSFER][FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "STAFF_SERVICE_TRANSFER_FATAL",
      });
    }
  }
);


/* AUTODEAR_DIRECTOR_CARD_EDITOR_V1 — staff may edit only unclaimed staff-created cards.
 * Never changes ownership, reviews, gallery, services, address or schedule.
 */
app.patch("/api/business-directory/staff/services/:stationId/profile", async (req, res) => {
  try {
    await requireBusinessDirectoryStaffUser(req);
    const db = getStaffServiceManagementDb();
    const stationId = String(req.params?.stationId || "").trim();
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(stationId)) {
      return res.status(400).json({ ok: false, message: "Некорректный ID сервиса." });
    }
    const { data: existing, error: findError } = await db.from("stations")
      .select("id,owner_id,created_source,ownership_status").eq("id", stationId).maybeSingle();
    if (findError) return res.status(500).json({ ok: false, message: "Не удалось проверить сервис." });
    if (!existing) return res.status(404).json({ ok: false, message: "Сервис не найден." });
    if (existing.created_source !== "autodear_staff" || existing.owner_id || existing.ownership_status !== "unclaimed") {
      return res.status(403).json({ ok: false, message: "Редактирование доступно только для ещё не переданных карточек директора." });
    }
    const rawDescription = req.body?.description;
    const rawYears = req.body?.experienceYears;
    const rawMode = req.body?.experienceMode ?? "exact";
    if (!["exact", "more_than", "up_to"].includes(rawMode)) {
      return res.status(400).json({ ok: false, message: "Укажите допустимый вариант стажа." });
    }
    if (typeof rawDescription !== "string" || rawDescription.trim().length > 2000) {
      return res.status(400).json({ ok: false, message: "Описание должно быть текстом до 2000 символов." });
    }
    const years = rawYears == null || rawYears === "" ? null : Number(rawYears);
    if (years !== null && (!Number.isInteger(years) || years < 1 || years > 150)) {
      return res.status(400).json({ ok: false, message: "Стаж работы должен быть от 1 до 150 лет." });
    }
    const { data: saved, error: updateError } = await db.from("stations")
      .update({ description: rawDescription.trim(), experience_years: years,
        experience_qualifier: years == null || rawMode === "exact" ? null : rawMode })
      .eq("id", stationId).is("owner_id", null).eq("created_source", "autodear_staff")
      .eq("ownership_status", "unclaimed").select("id,description,experience_years,experience_qualifier").maybeSingle();
    if (updateError) {
      console.error("[AUTODEAR][STAFF_PROFILE_EDIT]", updateError);
      return res.status(500).json({ ok: false, message: "Не удалось сохранить описание сервиса." });
    }
    if (!saved) return res.status(409).json({ ok: false, message: "Владение сервисом изменилось; обновление отменено." });
    return res.json({ ok: true, station: { id: saved.id, description: saved.description, experienceYears: saved.experience_years, experienceMode: saved.experience_qualifier || "exact" } });
  } catch (error) {
    return res.status(Number(error?.statusCode || 500)).json({ ok: false, message: "Недостаточно прав или сервер временно недоступен." });
  }
});

/*
 * STAFF_SERVICE_DELETE_V1
 *
 * "Удаление" сервиса директором означает
 * убрать карточку из каталога, а не уничтожить
 * историю посещений, отзывов и прочих связанных
 * данных.
 *
 * Поэтому используем is_active=false.
 *
 * Карточка остаётся в базе и видна директору
 * в разделе управления.
 */
app.delete(
  "/api/business-directory/staff/services/:stationId",
  async (req, res) => {
    try {
      const staffUser =
        await requireBusinessDirectoryStaffUser(
          req
        );

      const db =
        getStaffServiceManagementDb();

      const stationId =
        String(
          req.params?.stationId ||
          ""
        ).trim();

      if (!stationId) {
        return res.status(400).json({
          ok: false,
          error:
            "STAFF_SERVICE_ID_REQUIRED",
          message:
            "Не указан сервис.",
        });
      }

      const {
        data: station,
        error: lookupError,
      } = await db
        .from("stations")
        .select(
          [
            "id",
            "name",
            "owner_id",
            "is_active",
            "status",
          ].join(",")
        )
        .eq(
          "id",
          stationId
        )
        .maybeSingle();

      if (lookupError) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_DELETE][LOOKUP_ERROR]",
          lookupError
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICE_DELETE_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(404).json({
          ok: false,
          error:
            "STAFF_SERVICE_NOT_FOUND",
          message:
            "Сервис уже отсутствует.",
        });
      }

      if (
        station.is_active ===
        false
      ) {
        return res.json({
          ok: true,
          deleted: true,
          alreadyDeleted:
            true,
          stationId,
        });
      }

      const {
        data: deletedStation,
        error: deleteError,
      } = await db
        .from("stations")
        .update({
          is_active:
            false,
        })
        .eq(
          "id",
          stationId
        )
        .select(
          "id,name,owner_id,is_active,status"
        )
        .single();

      if (deleteError) {
        console.error(
          "[AUTODEAR][STAFF_SERVICE_DELETE][UPDATE_ERROR]",
          {
            stationId,
            code:
              deleteError.code ||
              null,
            message:
              deleteError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "STAFF_SERVICE_DELETE_FAILED",
          message:
            "Не удалось удалить сервис из каталога.",
        });
      }

      console.log(
        "[AUTODEAR][STAFF_SERVICE_DELETE][SUCCESS]",
        {
          stationId,
          staffUserId:
            staffUser?.id ||
            null,
          ownerId:
            station.owner_id ||
            null,
        }
      );

      return res.json({
        ok: true,

        deleted:
          true,

        stationId,

        service:
          deletedStation ||
          null,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][STAFF_SERVICE_DELETE][FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "STAFF_SERVICE_DELETE_FATAL",
      });
    }
  }
);




/*
 * Candidate discovery for a logged-in business account.
 *
 * Only explicitly staff-created, still-unclaimed listings
 * participate in ownership discovery.
 */
app.get(
  "/api/business-directory/claim/candidates",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const user =
        authResult?.user || null;

      const userId =
        String(
          user?.id || ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const {
        data: profile,
        error: profileError,
      } = await supabase
        .from("profiles")
        .select(
          "id,auth_user_id,name,email,phone,city,role"
        )
        .or(
          `auth_user_id.eq.${userId},id.eq.${userId}`
        )
        .limit(1)
        .maybeSingle();

      if (profileError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_PROFILE_LOOKUP_FAILED",
        });
      }

      /*
       * Если экран регистрации передал телефон бизнеса,
       * он важнее общего телефона профиля.
       */
      const requestedPhone =
        normalizeBusinessListingPhone(
          req.query?.phone
        );

      const profilePhone =
        normalizeBusinessListingPhone(
          profile?.phone
        );

      const phone =
        requestedPhone ||
        profilePhone;

      const city =
        String(
          req.query?.city ||
          profile?.city ||
          ""
        ).trim();

      const name =
        String(
          req.query?.name ||
          ""
        ).trim();

      const address =
        String(
          req.query?.address ||
          ""
        ).trim();

      if (
        !phone &&
        !name &&
        !address
      ) {
        return res.json({
          ok: true,
          candidates: [],
          count: 0,
          match:
            "none",
        });
      }

      /*
       * Здесь ищем ТОЛЬКО созданные AUTODEAR
       * карточки без владельца.
       *
       * Совпадение никогда не передаёт владение
       * автоматически. Оно лишь предлагает
       * существующую карточку пользователю.
       */
      const candidates =
        await findBusinessListingDuplicateCandidates(
          {
            name,
            address,
            city,
            phone,
          },
          {
            unclaimedOnly:
              true,
          }
        );

      const limitedCandidates =
        candidates.slice(
          0,
          20
        );

      return res.json({
        ok: true,

        candidates:
          limitedCandidates,

        count:
          limitedCandidates.length,

        match:
          limitedCandidates.length === 1
            ? "single"
            : limitedCandidates.length > 1
              ? "multiple"
              : "none",
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][CANDIDATES_FATAL]",
        error
      );

      return res.status(500).json({
        ok: false,
        error:
          error?.message ||
          "BUSINESS_CLAIM_CANDIDATES_FATAL",
      });
    }
  }
);


/*
 * Create a manual ownership-confirmation request.
 *
 * IMPORTANT:
 * This endpoint never changes stations.owner_id.
 */
app.post(
  "/api/business-directory/claim/requests",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const user =
        authResult?.user || null;

      const userId =
        String(
          user?.id || ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const stationId =
        String(
          req.body?.stationId ||
          ""
        ).trim();

      if (!stationId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_ID_REQUIRED",
        });
      }

      const {
        data: station,
        error: stationError,
      } = await supabase
        .from("stations")
        .select(
          "id,owner_id,ownership_status,created_source,name"
        )
        .eq(
          "id",
          stationId
        )
        .is(
          "owner_id",
          null
        )
        .eq(
          "created_source",
          "autodear_staff"
        )
        .eq(
          "ownership_status",
          "unclaimed"
        )
        .maybeSingle();

      if (stationError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_LISTING_NOT_CLAIMABLE",
        });
      }

      const {
        data: profile,
        error: profileError,
      } = await supabase
        .from("profiles")
        .select(
          "id,auth_user_id,email,phone,role"
        )
        .or(
          `auth_user_id.eq.${userId},id.eq.${userId}`
        )
        .limit(1)
        .maybeSingle();

      if (profileError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_PROFILE_LOOKUP_FAILED",
        });
      }

      /*
       * BUSINESS_CLAIM_DOCUMENT_DRAFT_V5
       *
       * Claiming an existing AUTODEAR business card must be
       * started from the authenticated business account.
       */
      const profileRole =
        String(
          profile?.role ||
          ""
        )
          .trim()
          .toLowerCase();

      if (
        profileRole !==
        "business"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_ACCOUNT_REQUIRED",
          message:
            "Для подтверждения бизнеса сначала создайте или войдите в бизнес-аккаунт AUTODEAR.",
        });
      }

      /*
       * BUSINESS_CLAIM_BUSINESS_ACCOUNT_GUARD_V1
       *
       * Claiming an existing AUTODEAR card is allowed only
       * for a real business account with a legal form:
       * self-employed / IP / LLC.
       */
      const {
        data: businessAccount,
        error: businessAccountError,
      } = await supabase
        .from("business_accounts")
        .select(
          [
            "id",
            "auth_user_id",
            "business_type",
            "business_name",
            "legal_name",
            "inn",
            "ogrn",
            "phone",
            "email",
            "city",
            "status",
          ].join(",")
        )
        .eq(
          "auth_user_id",
          userId
        )
        .limit(1)
        .maybeSingle();

      if (businessAccountError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_BUSINESS_ACCOUNT_LOOKUP_FAILED",
        });
      }

      const businessType =
        String(
          businessAccount?.business_type ||
          ""
        )
          .trim()
          .toLowerCase();

      if (
        !businessAccount ||
        ![
          "self",
          "ip",
          "ooo",
        ].includes(
          businessType
        )
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_BUSINESS_ACCOUNT_REQUIRED",
          message:
            "Сначала зарегистрируйте бизнес-аккаунт как самозанятый, ИП или ООО.",
        });
      }


      /*
       * Resume the same unfinished ownership request.
       * The DB claim row is the source of truth.
       */
      /*
       * BUSINESS_CLAIM_APPLICANT_REVIEW_MESSAGE_V2
       *
       * When applicant resumes an unfinished claim,
       * return the current AUTODEAR review message too.
       */
      const openClaimStatuses = [
        "requested",
        "draft_documents",
        "under_review",
        "needs_information",
        "approved",
      ];

      const {
        data: existingClaim,
        error: existingClaimError,
      } = await supabase
        .from(
          "business_listing_claims"
        )
        .select(
          [
            "id",
            "station_id",
            "status",
            "method",
            "chat_id",
            "staff_note",
            "submitted_at",
            "needs_information_at",
            "created_at",
            "updated_at",
          ].join(",")
        )
        .eq(
          "station_id",
          stationId
        )
        .eq(
          "requesting_auth_user_id",
          userId
        )
        .in(
          "status",
          openClaimStatuses
        )
        .order(
          "created_at",
          {
            ascending:
              false,
          }
        )
        .limit(1)
        .maybeSingle();

      if (existingClaimError) {
        console.error(
          "[AUTODEAR][BUSINESS_CLAIM][EXISTING_LOOKUP_ERROR]",
          {
            userId,
            stationId,
            code:
              existingClaimError.code ||
              null,
            message:
              existingClaimError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_EXISTING_LOOKUP_FAILED",
        });
      }

      if (existingClaim) {
        return res.json({
          ok: true,
          resumed: true,
          duplicate: true,
          claim:
            existingClaim,
        });
      }

      const nowIso =
        new Date()
          .toISOString();

      const payload = {
        station_id:
          stationId,

        requesting_auth_user_id:
          userId,

        requesting_profile_id:
          profile?.id ||
          null,

        method:
          "documents",

        status:
          "draft_documents",

        last_applicant_action_at:
          nowIso,

        applicant_phone:
          profile?.phone ||
          null,

        applicant_email:
          profile?.email ||
          user?.email ||
          null,

        applicant_note:
          String(
            req.body?.note ||
            ""
          )
            .trim()
            .slice(
              0,
              2000
            ) ||
          null,
      };

      const {
        data: claim,
        error: claimError,
      } = await supabase
        .from(
          "business_listing_claims"
        )
        .insert(payload)
        .select(
          [
            "id",
            "station_id",
            "status",
            "method",
            "chat_id",
            "staff_note",
            "submitted_at",
            "needs_information_at",
            "created_at",
            "updated_at",
          ].join(",")
        )
        .single();

      if (claimError) {
        /*
         * Partial unique index protects against duplicate
         * simultaneously-open requests.
         */
        if (
          String(
            claimError.code ||
            ""
          ) === "23505"
        ) {
          const {
            data: existing,
          } = await supabase
            .from(
              "business_listing_claims"
            )
            .select(
              [
                "id",
                "station_id",
                "status",
                "method",
                "chat_id",
                "staff_note",
                "submitted_at",
                "needs_information_at",
                "created_at",
                "updated_at",
              ].join(",")
            )
            .eq(
              "station_id",
              stationId
            )
            .eq(
              "requesting_auth_user_id",
              userId
            )
            .in(
              "status",
              [
                "requested",
                "draft_documents",
                "under_review",
                "needs_information",
                "approved",
              ]
            )
            .order(
              "created_at",
              {
                ascending:
                  false,
              }
            )
            .limit(1)
            .maybeSingle();

          return res.json({
            ok: true,
            duplicate: true,
            claim:
              existing ||
              null,
          });
        }

        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][CLAIM_REQUEST_ERROR]",
          claimError
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_REQUEST_FAILED",
        });
      }

      return res.status(201).json({
        ok: true,
        claim,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][CLAIM_REQUEST_FATAL]",
        error
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CLAIM_REQUEST_FATAL",
      });
    }
  }
);




/*
 * BUSINESS_CLAIM_DOCUMENT_UPLOAD_V1
 *
 * Applicant document routes.
 *
 * Files live only in the private
 * business-claim-documents Storage bucket.
 */


/*
 * List documents already attached to applicant's own claim.
 */
app.get(
  "/api/business-directory/claim/requests/:claimId/documents",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const userId =
        String(
          authResult?.user?.id ||
          ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const claimId =
        String(
          req.params?.claimId ||
          ""
        ).trim();

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      const {
        data: claim,
        error: claimError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .select(
          [
            "id",
            "station_id",
            "requesting_auth_user_id",
            "status",
            "method",
            "staff_note",
            "submitted_at",
            "needs_information_at",
          ].join(",")
        )
        .eq(
          "id",
          claimId
        )
        .eq(
          "requesting_auth_user_id",
          userId
        )
        .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_NOT_FOUND",
        });
      }

      const {
        data: documents,
        error: documentsError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claim_documents"
        )
        .select(
          [
            "id",
            "claim_id",
            "original_name",
            "mime_type",
            "size_bytes",
            "status",
            "created_at",
          ].join(",")
        )
        .eq(
          "claim_id",
          claimId
        )
        .eq(
          "status",
          "active"
        )
        .order(
          "created_at",
          {
            ascending:
              true,
          }
        );

      if (documentsError) {
        throw documentsError;
      }

      return res.json({
        ok: true,
        claim: {
          id:
            claim.id,
          stationId:
            claim.station_id,
          status:
            claim.status,
          method:
            claim.method,

          staffNote:
            claim.staff_note ||
            null,

          submittedAt:
            claim.submitted_at ||
            null,

          needsInformationAt:
            claim.needs_information_at ||
            null,
        },
        documents:
          Array.isArray(documents)
            ? documents
            : [],
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][DOCUMENTS_LIST_FATAL]",
        error
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CLAIM_DOCUMENTS_LIST_FAILED",
      });
    }
  }
);


/*
 * Upload one ownership proof document.
 */
app.post(
  "/api/business-directory/claim/requests/:claimId/documents",
  businessClaimDocumentUpload.single(
    "file"
  ),
  async (req, res) => {
    let uploadedStoragePath =
      null;

    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const userId =
        String(
          authResult?.user?.id ||
          ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const claimId =
        String(
          req.params?.claimId ||
          ""
        ).trim();

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      const file =
        req.file ||
        null;

      if (
        !file ||
        !file.buffer ||
        !file.size
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_DOCUMENT_REQUIRED",
          message:
            "Выберите документ или фотографию.",
        });
      }

      const mimeType =
        String(
          file.mimetype ||
          ""
        )
          .trim()
          .toLowerCase();

      const allowedTypes =
        new Set([
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
        ]);

      if (
        !allowedTypes.has(
          mimeType
        )
      ) {
        return res.status(415).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_DOCUMENT_TYPE_NOT_ALLOWED",
          message:
            "Можно загрузить PDF, JPEG, PNG или WebP.",
        });
      }

      if (
        Number(file.size) >
        15 * 1024 * 1024
      ) {
        return res.status(413).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_DOCUMENT_TOO_LARGE",
          message:
            "Размер одного файла не должен превышать 15 МБ.",
        });
      }

      const {
        data: claim,
        error: claimError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .select(
          "id,station_id,requesting_auth_user_id,status,method"
        )
        .eq(
          "id",
          claimId
        )
        .eq(
          "requesting_auth_user_id",
          userId
        )
        .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_NOT_FOUND",
        });
      }

      if (
        ![
          "draft_documents",
          "needs_information",
        ].includes(
          String(
            claim.status ||
            ""
          )
        )
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_DOCUMENT_UPLOAD_NOT_ALLOWED",
        });
      }

      const extensionByMime = {
        "application/pdf":
          "pdf",
        "image/jpeg":
          "jpg",
        "image/png":
          "png",
        "image/webp":
          "webp",
      };

      const extension =
        extensionByMime[
          mimeType
        ];

      const documentId =
        crypto.randomUUID();

      const storagePath =
        [
          claimId,
          userId,
          `${documentId}.${extension}`,
        ].join("/");

      uploadedStoragePath =
        storagePath;

      const {
        error: uploadError,
      } = await supabaseServiceRole
        .storage
        .from(
          "business-claim-documents"
        )
        .upload(
          storagePath,
          file.buffer,
          {
            contentType:
              mimeType,
            upsert:
              false,
          }
        );

      if (uploadError) {
        throw uploadError;
      }

      const originalName =
        String(
          file.originalname ||
          "Документ"
        )
          .trim()
          .slice(
            0,
            300
          ) ||
        "Документ";

      const {
        data: document,
        error: insertError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claim_documents"
        )
        .insert({
          id:
            documentId,

          claim_id:
            claimId,

          uploaded_by_user_id:
            userId,

          storage_bucket:
            "business-claim-documents",

          storage_path:
            storagePath,

          original_name:
            originalName,

          mime_type:
            mimeType,

          size_bytes:
            Number(
              file.size
            ),

          status:
            "active",
        })
        .select(
          [
            "id",
            "claim_id",
            "original_name",
            "mime_type",
            "size_bytes",
            "status",
            "created_at",
          ].join(",")
        )
        .single();

      if (insertError) {
        await supabaseServiceRole
          .storage
          .from(
            "business-claim-documents"
          )
          .remove([
            storagePath,
          ]);

        uploadedStoragePath =
          null;

        throw insertError;
      }

      const nowIso =
        new Date()
          .toISOString();

      await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .update({
          last_applicant_action_at:
            nowIso,

          updated_at:
            nowIso,
        })
        .eq(
          "id",
          claimId
        )
        .eq(
          "requesting_auth_user_id",
          userId
        );

      uploadedStoragePath =
        null;

      return res.status(201).json({
        ok: true,
        document,
      });

    } catch (error) {
      if (
        uploadedStoragePath &&
        supabaseServiceRole
      ) {
        try {
          await supabaseServiceRole
            .storage
            .from(
              "business-claim-documents"
            )
            .remove([
              uploadedStoragePath,
            ]);
        } catch {}
      }

      if (
        error?.code ===
        "LIMIT_FILE_SIZE"
      ) {
        return res.status(413).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_DOCUMENT_TOO_LARGE",
        });
      }

      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][DOCUMENT_UPLOAD_FATAL]",
        error
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CLAIM_DOCUMENT_UPLOAD_FAILED",
      });
    }
  }
);


/*
 * Submit claim for AUTODEAR staff review.
 *
 * At least one active proof document is mandatory.
 */
app.post(
  "/api/business-directory/claim/requests/:claimId/submit",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const userId =
        String(
          authResult?.user?.id ||
          ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const claimId =
        String(
          req.params?.claimId ||
          ""
        ).trim();

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      const {
        data: claim,
        error: claimError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .select(
          [
            "id",
            "station_id",
            "requesting_auth_user_id",
            "status",
            "method",
            "needs_information_at",
            "last_applicant_action_at",
          ].join(",")
        )
        .eq(
          "id",
          claimId
        )
        .eq(
          "requesting_auth_user_id",
          userId
        )
        .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_NOT_FOUND",
        });
      }

      if (
        ![
          "draft_documents",
          "needs_information",
        ].includes(
          String(
            claim.status ||
            ""
          )
        )
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_SUBMIT_NOT_ALLOWED",
          status:
            claim.status ||
            null,
        });
      }

      /*
       * BUSINESS_CLAIM_TRANSFER_GUARDS_V1
       *
       * After AUTODEAR requests more information,
       * applicant must perform a new action first.
       * Uploading a new document updates
       * last_applicant_action_at.
       */
      if (
        String(
          claim.status ||
          ""
        ) ===
        "needs_information"
      ) {
        const requestedAt =
          Date.parse(
            String(
              claim.needs_information_at ||
              ""
            )
          );

        const applicantActionAt =
          Date.parse(
            String(
              claim.last_applicant_action_at ||
              ""
            )
          );

        if (
          !Number.isFinite(
            requestedAt
          ) ||
          !Number.isFinite(
            applicantActionAt
          ) ||
          applicantActionAt <=
            requestedAt
        ) {
          return res.status(409).json({
            ok: false,
            error:
              "BUSINESS_CLAIM_ADDITIONAL_INFORMATION_REQUIRED",
            message:
              "Добавьте запрошенный документ или сведения перед повторной отправкой.",
          });
        }
      }

      const {
        count: documentCount,
        error: documentCountError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claim_documents"
        )
        .select(
          "id",
          {
            count:
              "exact",
            head:
              true,
          }
        )
        .eq(
          "claim_id",
          claimId
        )
        .eq(
          "status",
          "active"
        );

      if (documentCountError) {
        throw documentCountError;
      }

      if (
        !Number(
          documentCount ||
          0
        )
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_DOCUMENT_REQUIRED",
          message:
            "Перед отправкой приложите документ, подтверждающий право использования помещения по указанному адресу.",
        });
      }

      const nowIso =
        new Date()
          .toISOString();

      const {
        data: submittedClaim,
        error: submitError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .update({
          status:
            "under_review",

          submitted_at:
            nowIso,

          needs_information_at:
            null,

          last_applicant_action_at:
            nowIso,

          updated_at:
            nowIso,
        })
        .eq(
          "id",
          claimId
        )
        .eq(
          "requesting_auth_user_id",
          userId
        )
        .in(
          "status",
          [
            "draft_documents",
            "needs_information",
          ]
        )
        .select(
          [
            "id",
            "station_id",
            "status",
            "method",
            "chat_id",
            "submitted_at",
            "updated_at",
          ].join(",")
        )
        .maybeSingle();

      if (submitError) {
        throw submitError;
      }

      if (!submittedClaim) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_SUBMIT_STATE_CHANGED",
        });
      }

      return res.json({
        ok: true,
        claim:
          submittedClaim,
        documentCount:
          Number(
            documentCount ||
            0
          ),
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][SUBMIT_FATAL]",
        error
      );

      return res.status(500).json({
        ok: false,
        error:
          "BUSINESS_CLAIM_SUBMIT_FAILED",
      });
    }
  }
);


/*
 * BUSINESS LISTING CLAIM — STAFF REVIEW
 */

/* AUTODEAR_BUSINESS_CLAIM_COUNT_V20
 * The badge does NOT need station or applicant enrichment. This endpoint
 * shares the same staff authorization as the full ownership-claims queue.
 * It is read-only and returns only the count of actionable claims.
 */
app.get(
  "/api/business-directory/staff/claim-review-count",
  async (req, res) => {
    const startedAt = Date.now();
    try {
      if (!supabase) {
        return res.status(503).json({ok: false, error: "SUPABASE_NOT_CONFIGURED"});
      }
      await requireBusinessDirectoryStaffUser(req);
      const { count, error } = await supabase
        .from("business_listing_claims")
        .select("id", {count: "exact", head: true})
        .in("status", ["under_review", "needs_information"]);
      if (error) throw error;
      const result = Number(count);
      if (!Number.isSafeInteger(result) || result < 0) {
        throw new Error("BUSINESS_CLAIM_COUNT_INVALID");
      }
      res.set("Cache-Control", "private, no-store");
      console.log("[AUTODEAR][BUSINESS_CLAIMS][BADGE_COUNT_V20]", {
        elapsedMs: Date.now() - startedAt,
      });
      return res.json({ok: true, count: result});
    } catch (error) {
      const status = Number(error?.statusCode || 500);
      console.error("[AUTODEAR][BUSINESS_CLAIMS][BADGE_COUNT_ERROR_V20]", {
        elapsedMs: Date.now() - startedAt,
        message: String(error?.message || error).slice(0, 180),
      });
      return res.status(status).json({ok: false, error: "BUSINESS_CLAIM_COUNT_UNAVAILABLE"});
    }
  }
);

app.get(
  "/api/business-directory/staff/claim-requests",
  async (req, res) => {
    try {
      const reviewQueueStartedAt = Date.now();

      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      await requireBusinessDirectoryStaffUser(req);

      const requestedStatus =
        String(req.query?.status || "").trim();

      /* AUTODEAR_STAFF_REVIEW_QUEUE_V18:
       * Only the actionable review queue needs applicant enrichment.
       * Other staff callers without ?queue=review keep historical semantics.
       */
      const reviewQueueOnly =
        String(req.query?.queue || "").trim() === "review";


      const allowedStatuses =
        new Set([
          "requested",
          "under_review",
          "needs_information",
          "approved",
          "rejected",
          "claimed",
          "cancelled",
        ]);

      let query =
        supabase
          .from("business_listing_claims")
          .select(
            [
              "id",
              "station_id",
              "requesting_auth_user_id",
              "requesting_profile_id",
              "method",
              "status",
              "applicant_phone",
              "applicant_email",
              "staff_note",
              "applicant_note",
              "decided_by_user_id",
              "decided_at",
              "claimed_at",
              "created_at",
              "submitted_at",
              "updated_at",
            ].join(",")
          )
          .order(
            "created_at",
            { ascending: false }
          )
          .limit(200);

      if (reviewQueueOnly) {
        // The client already keeps only these same two states.
        // Filter at the database, before stations/applicants enrichment.
        query = query.in("status", ["under_review", "needs_information"]);
      } else if (
        requestedStatus &&
        allowedStatuses.has(requestedStatus)
      ) {
        query =
          query.eq(
            "status",
            requestedStatus
          );
      } else {
        /*
         * draft_documents is private to the applicant.
         * Staff sees a claim only after submission.
         */
        query =
          query.in(
            "status",
            [
              "requested",
              "under_review",
              "needs_information",
              "approved",
              "rejected",
              "claimed",
              "cancelled",
            ]
          );
      }

      const {
        data: claims,
        error: claimsError,
      } = await query;

      if (claimsError) {
        throw claimsError;
      }

      const claimRows =
        Array.isArray(claims)
          ? claims
          : [];

      const stationIds =
        [
          ...new Set(
            claimRows
              .map((item) =>
                String(
                  item?.station_id || ""
                ).trim()
              )
              .filter(Boolean)
          ),
        ];

      let stationRows = [];

      if (stationIds.length) {
        const {
          data,
          error,
        } =
          await supabase
            .from("stations")
            .select(
              [
                "id",
                "name",
                "address",
                "city",
                "phone",
                "owner_id",
                "ownership_status",
                "created_source",
              ].join(",")
            )
            .in(
              "id",
              stationIds
            );

        if (error) {
          throw error;
        }

        stationRows =
          Array.isArray(data)
            ? data
            : [];
      }

      const stationById =
        new Map(
          stationRows.map(
            (station) => [
              String(station.id),
              station,
            ]
          )
        );


      /*
       * STAFF_CLAIM_APPLICANT_ENRICHMENT_V1
       *
       * Director must see the real applicant of THIS claim,
       * not a global list of business accounts.
       */
      const applicantAuthIds =
        [
          ...new Set(
            claimRows
              .map((item) =>
                String(
                  item?.requesting_auth_user_id ||
                  ""
                ).trim()
              )
              .filter(Boolean)
          ),
        ];

      const applicantProfileIds =
        [
          ...new Set(
            claimRows
              .map((item) =>
                String(
                  item?.requesting_profile_id ||
                  ""
                ).trim()
              )
              .filter(Boolean)
          ),
        ];

      const applicantProfilesByKey =
        new Map();

      const applicantBusinessAccountsByAuthId =
        new Map();

      try {
        const applicantDb =
          supabaseServiceRole ||
          supabase;

        const [
          profilesByAuthResult,
          profilesByIdResult,
          businessAccountsResult,
        ] = await Promise.all([
          applicantAuthIds.length
            ? applicantDb
                .from("profiles")
                .select(
                  "id,auth_user_id,name,email,phone,role"
                )
                .in(
                  "auth_user_id",
                  applicantAuthIds
                )
            : Promise.resolve({
                data: [],
                error: null,
              }),

          applicantProfileIds.length
            ? applicantDb
                .from("profiles")
                .select(
                  "id,auth_user_id,name,email,phone,role"
                )
                .in(
                  "id",
                  applicantProfileIds
                )
            : Promise.resolve({
                data: [],
                error: null,
              }),

          applicantAuthIds.length
            ? applicantDb
                .from("business_accounts")
                .select(
                  [
                    "id",
                    "auth_user_id",
                    "business_type",
                    "business_name",
                    "legal_name",
                    "inn",
                    "ogrn",
                    "phone",
                    "email",
                    "city",
                    "status",
                  ].join(",")
                )
                .in(
                  "auth_user_id",
                  applicantAuthIds
                )
            : Promise.resolve({
                data: [],
                error: null,
              }),
        ]);

        if (profilesByAuthResult?.error) {
          console.warn(
            "[AUTODEAR][BUSINESS_CLAIM][APPLICANT_PROFILE_AUTH_LOOKUP]",
            profilesByAuthResult.error
          );
        }

        if (profilesByIdResult?.error) {
          console.warn(
            "[AUTODEAR][BUSINESS_CLAIM][APPLICANT_PROFILE_ID_LOOKUP]",
            profilesByIdResult.error
          );
        }

        if (businessAccountsResult?.error) {
          console.warn(
            "[AUTODEAR][BUSINESS_CLAIM][APPLICANT_BUSINESS_ACCOUNT_LOOKUP]",
            businessAccountsResult.error
          );
        }

        for (
          const profile of
          Array.isArray(
            profilesByAuthResult?.data
          )
            ? profilesByAuthResult.data
            : []
        ) {
          if (profile?.auth_user_id) {
            applicantProfilesByKey.set(
              String(
                profile.auth_user_id
              ),
              profile
            );
          }

          if (profile?.id) {
            applicantProfilesByKey.set(
              String(profile.id),
              profile
            );
          }
        }

        for (
          const profile of
          Array.isArray(
            profilesByIdResult?.data
          )
            ? profilesByIdResult.data
            : []
        ) {
          if (profile?.id) {
            applicantProfilesByKey.set(
              String(profile.id),
              profile
            );
          }

          if (profile?.auth_user_id) {
            applicantProfilesByKey.set(
              String(
                profile.auth_user_id
              ),
              profile
            );
          }
        }

        for (
          const account of
          Array.isArray(
            businessAccountsResult?.data
          )
            ? businessAccountsResult.data
            : []
        ) {
          if (account?.auth_user_id) {
            applicantBusinessAccountsByAuthId.set(
              String(
                account.auth_user_id
              ),
              account
            );
          }
        }
      } catch (error) {
        console.warn(
          "[AUTODEAR][BUSINESS_CLAIM][APPLICANT_ENRICHMENT_FAILED]",
          error
        );
      }

      console.log("[AUTODEAR][BUSINESS_CLAIMS][QUEUE_V18]", {
        reviewQueueOnly,
        rows: claimRows.length,
        elapsedMs: Date.now() - reviewQueueStartedAt,
      });

      return res.json({
        ok: true,
        claims:
          claimRows.map(
            (claim) => ({
              ...claim,
              station:
                stationById.get(
                  String(
                    claim.station_id
                  )
                ) || null,

              applicant:
                (() => {
                  const authUserId =
                    String(
                      claim?.requesting_auth_user_id ||
                      ""
                    ).trim();

                  const profileId =
                    String(
                      claim?.requesting_profile_id ||
                      ""
                    ).trim();

                  const profile =
                    applicantProfilesByKey.get(
                      authUserId
                    ) ||
                    applicantProfilesByKey.get(
                      profileId
                    ) ||
                    null;

                  const businessAccount =
                    authUserId
                      ? (
                          applicantBusinessAccountsByAuthId.get(
                            authUserId
                          ) ||
                          null
                        )
                      : null;

                  const name =
                    String(
                      profile?.name ||
                      businessAccount?.business_name ||
                      businessAccount?.legal_name ||
                      claim?.applicant_email ||
                      claim?.applicant_phone ||
                      authUserId ||
                      "Заявитель не указан"
                    ).trim();

                  return {
                    authUserId:
                      authUserId ||
                      null,

                    profileId:
                      profileId ||
                      null,

                    name,

                    role:
                      profile?.role ||
                      "business",

                    businessType:
                      businessAccount?.business_type ||
                      null,

                    businessName:
                      businessAccount?.business_name ||
                      null,

                    legalName:
                      businessAccount?.legal_name ||
                      null,

                    inn:
                      businessAccount?.inn ||
                      null,

                    ogrn:
                      businessAccount?.ogrn ||
                      null,

                    phone:
                      claim?.applicant_phone ||
                      businessAccount?.phone ||
                      profile?.phone ||
                      null,

                    email:
                      claim?.applicant_email ||
                      businessAccount?.email ||
                      profile?.email ||
                      null,

                    city:
                      businessAccount?.city ||
                      null,

                    status:
                      businessAccount?.status ||
                      null,
                  };
                })(),
            })
          ),
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][STAFF_LIST_FATAL]",
        error
      );

      return res
        .status(status)
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_CLAIM_STAFF_LIST_FATAL",
        });
    }
  }
);



/*
 * BUSINESS_CLAIM_STAFF_REVIEW_V1
 *
 * Staff review of private ownership documents.
 * Files remain PRIVATE in Storage.
 */


/*
 * Staff-only document list.
 * Every file URL is temporary.
 */
app.get(
  "/api/business-directory/staff/claim-requests/:claimId/documents",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      await requireBusinessDirectoryStaffUser(
        req
      );

      const claimId =
        String(
          req.params?.claimId ||
          ""
        ).trim();

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      const {
        data: claim,
        error: claimError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .select(
          [
            "id",
            "station_id",
            "requesting_auth_user_id",
            "status",
            "method",
            "submitted_at",
          ].join(",")
        )
        .eq(
          "id",
          claimId
        )
        .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_NOT_FOUND",
        });
      }

      const {
        data: rows,
        error: documentsError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claim_documents"
        )
        .select(
          [
            "id",
            "claim_id",
            "storage_bucket",
            "storage_path",
            "original_name",
            "mime_type",
            "size_bytes",
            "status",
            "created_at",
          ].join(",")
        )
        .eq(
          "claim_id",
          claimId
        )
        .eq(
          "status",
          "active"
        )
        .order(
          "created_at",
          {
            ascending:
              true,
          }
        );

      if (documentsError) {
        throw documentsError;
      }

      const documents = [];

      for (
        const row of
        Array.isArray(rows)
          ? rows
          : []
      ) {
        const bucket =
          String(
            row?.storage_bucket ||
            "business-claim-documents"
          ).trim();

        const storagePath =
          String(
            row?.storage_path ||
            ""
          ).trim();

        if (!storagePath) {
          continue;
        }

        const {
          data: signed,
          error: signedError,
        } = await supabaseServiceRole
          .storage
          .from(bucket)
          .createSignedUrl(
            storagePath,
            10 * 60
          );

        if (
          signedError ||
          !signed?.signedUrl
        ) {
          console.warn(
            "[AUTODEAR][BUSINESS_CLAIM][STAFF_DOCUMENT_SIGN_FAILED]",
            {
              claimId,
              documentId:
                row?.id ||
                null,
              message:
                signedError?.message ||
                null,
            }
          );

          return res.status(500).json({
            ok: false,
            error:
              "BUSINESS_CLAIM_DOCUMENT_SIGN_FAILED",
          });
        }

        documents.push({
          id:
            row.id,

          claimId:
            row.claim_id,

          originalName:
            row.original_name ||
            null,

          mimeType:
            row.mime_type ||
            null,

          sizeBytes:
            row.size_bytes ??
            null,

          createdAt:
            row.created_at ||
            null,

          url:
            signed.signedUrl,

          expiresInSeconds:
            10 * 60,
        });
      }

      return res.json({
        ok: true,

        claim: {
          id:
            claim.id,

          stationId:
            claim.station_id,

          status:
            claim.status,

          submittedAt:
            claim.submitted_at ||
            null,
        },

        documents,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][STAFF_DOCUMENTS_FATAL]",
        error
      );

      return res
        .status(status)
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_CLAIM_STAFF_DOCUMENTS_FATAL",
        });
    }
  }
);


/*
 * Staff asks the applicant for more information.
 */
app.post(
  "/api/business-directory/staff/claim-requests/:claimId/request-info",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const staff =
        await requireBusinessDirectoryStaffUser(
          req
        );

      const claimId =
        String(
          req.params?.claimId ||
          ""
        ).trim();

      const note =
        String(
          req.body?.note ||
          ""
        )
          .trim()
          .slice(
            0,
            2000
          );

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      if (!note) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_STAFF_NOTE_REQUIRED",
          message:
            "Укажите, какие сведения или документы нужно предоставить.",
        });
      }

      const {
        data: claim,
        error: claimError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .select(
          [
            "id",
            "station_id",
            "status",
            "review_started_at",
          ].join(",")
        )
        .eq(
          "id",
          claimId
        )
        .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_NOT_FOUND",
        });
      }

      if (
        String(
          claim.status ||
          ""
        ) !==
        "under_review"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_REQUEST_INFO_NOT_ALLOWED",
          status:
            claim.status ||
            null,
        });
      }

      const nowIso =
        new Date()
          .toISOString();

      const {
        data: updatedClaim,
        error: updateError,
      } = await supabaseServiceRole
        .from(
          "business_listing_claims"
        )
        .update({
          status:
            "needs_information",

          staff_note:
            note,

          review_started_at:
            claim.review_started_at ||
            nowIso,

          needs_information_at:
            nowIso,

          last_staff_action_at:
            nowIso,

          updated_at:
            nowIso,
        })
        .eq(
          "id",
          claimId
        )
        .eq(
          "status",
          "under_review"
        )
        .select(
          [
            "id",
            "station_id",
            "status",
            "staff_note",
            "review_started_at",
            "needs_information_at",
            "last_staff_action_at",
            "updated_at",
          ].join(",")
        )
        .maybeSingle();

      if (updateError) {
        throw updateError;
      }

      if (!updatedClaim) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_REQUEST_INFO_STATE_CHANGED",
        });
      }

      return res.json({
        ok: true,
        claim:
          updatedClaim,

        requestedByUserId:
          staff?.user?.id ||
          null,
      });

    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][REQUEST_INFO_FATAL]",
        error
      );

      return res
        .status(status)
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_CLAIM_REQUEST_INFO_FATAL",
        });
    }
  }
);


app.post(
  "/api/business-directory/staff/claim-requests/:claimId/approve",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      const staff =
        await requireBusinessDirectoryStaffUser(req);

      const claimId =
        String(
          req.params?.claimId || ""
        ).trim();

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error: "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      const {
        data: claim,
        error: claimError,
      } =
        await supabase
          .from("business_listing_claims")
          .select(
            "id,station_id,requesting_auth_user_id,status"
          )
          .eq("id", claimId)
          .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error: "BUSINESS_CLAIM_NOT_FOUND",
        });
      }


      /*
       * BUSINESS_CLAIM_TRANSFER_GUARDS_V1
       *
       * Final ownership transfer is possible only after
       * applicant documents have been submitted and the
       * claim is actively under AUTODEAR review.
       */
      if (
        String(
          claim.status ||
          ""
        ) !==
        "under_review"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_TRANSFER_NOT_ALLOWED",
          status:
            claim.status ||
            null,
        });
      }

      const {
        data: result,
        error: rpcError,
      } =
        await supabase.rpc(
          "approve_business_listing_claim",
          {
            p_claim_id: claimId,
            p_staff_user_id:
              staff.user.id,
          }
        );

      if (rpcError) {
        throw rpcError;
      }

      if (!result?.ok) {
        return res.status(409).json(
          result || {
            ok: false,
            error:
              "BUSINESS_CLAIM_APPROVE_FAILED",
          }
        );
      }

      return res.json({
        ok: true,
        result,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][STAFF_APPROVE_FATAL]",
        error
      );

      return res
        .status(status)
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_CLAIM_STAFF_APPROVE_FATAL",
        });
    }
  }
);


app.post(
  "/api/business-directory/staff/claim-requests/:claimId/reject",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      const staff =
        await requireBusinessDirectoryStaffUser(req);

      const claimId =
        String(
          req.params?.claimId || ""
        ).trim();

      const staffNote =
        String(
          req.body?.note || ""
        )
          .trim()
          .slice(0, 2000) ||
        null;

      if (!claimId) {
        return res.status(400).json({
          ok: false,
          error: "BUSINESS_CLAIM_ID_REQUIRED",
        });
      }

      const {
        data: claim,
        error: claimError,
      } =
        await supabase
          .from("business_listing_claims")
          .select(
            "id,status"
          )
          .eq("id", claimId)
          .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      if (!claim) {
        return res.status(404).json({
          ok: false,
          error: "BUSINESS_CLAIM_NOT_FOUND",
        });
      }

      if (
        ![
          "requested",
          "under_review",
          "approved",
        ].includes(
          String(claim.status || "")
        )
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_NOT_REJECTABLE",
        });
      }

      const nowIso =
        new Date().toISOString();

      const {
        error: updateError,
      } =
        await supabase
          .from("business_listing_claims")
          .update({
            status: "rejected",
            staff_note: staffNote,
            decided_by_user_id:
              staff.user.id,
            decided_at: nowIso,
            updated_at: nowIso,
          })
          .eq("id", claimId);

      if (updateError) {
        throw updateError;
      }

      return res.json({
        ok: true,
        claimId,
        status: "rejected",
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][BUSINESS_CLAIM][STAFF_REJECT_FATAL]",
        error
      );

      return res
        .status(status)
        .json({
          ok: false,
          error:
            error?.message ||
            "BUSINESS_CLAIM_STAFF_REJECT_FATAL",
        });
    }
  }
);


/* BUSINESS_OWNERSHIP_TRANSFER_API_V1 */

const BUSINESS_OWNERSHIP_TRANSFER_TYPES = Object.freeze([
  "self",
  "ip",
  "ooo",
]);

function businessOwnershipTransferTypeLabel(value) {
  const type =
    String(value || "")
      .trim()
      .toLowerCase();

  if (type === "self") {
    return "Самозанятый";
  }

  if (type === "ip") {
    return "ИП";
  }

  if (type === "ooo") {
    return "ООО";
  }

  return "Бизнес";
}


async function getTransferAuth(req) {
  const authResult =
    await resolveAuthenticatedUser(req);

  const userId =
    String(
      authResult?.user?.id ||
      ""
    ).trim();

  return {
    userId,
    error:
      userId
        ? ""
        : (
            authResult?.error ||
            "AUTH_REQUIRED"
          ),
  };
}


async function getActiveBusinessAccountForTransfer(
  authUserId
) {
  const userId =
    String(
      authUserId ||
      ""
    ).trim();

  if (
    !userId ||
    !supabaseServiceRole
  ) {
    return null;
  }

  const {
    data,
    error,
  } =
    await supabaseServiceRole
      .from(
        "business_accounts"
      )
      .select(
        [
          "id",
          "auth_user_id",
          "business_type",
          "business_name",
          "legal_name",
          "city",
          "status",
        ].join(",")
      )
      .eq(
        "auth_user_id",
        userId
      )
      .eq(
        "status",
        "active"
      )
      .in(
        "business_type",
        BUSINESS_OWNERSHIP_TRANSFER_TYPES
      )
      .maybeSingle();

  if (error) {
    throw error;
  }

  return data || null;
}


function mapTransferOwner(
  account
) {
  if (!account) {
    return null;
  }

  return {
    id:
      account.id,

    authUserId:
      account.auth_user_id,

    businessType:
      account.business_type,

    businessTypeLabel:
      businessOwnershipTransferTypeLabel(
        account.business_type
      ),

    businessName:
      account.business_name ||
      account.legal_name ||
      "Бизнес",

    legalName:
      account.legal_name ||
      null,

    city:
      account.city ||
      null,
  };
}


async function notifyBusinessOwnershipTransfer(
  input
) {
  const recipientBusinessId =
    String(
      input?.recipientBusinessId ||
      ""
    ).trim();

  const transferId =
    String(
      input?.transferId ||
      ""
    ).trim();

  if (
    !recipientBusinessId ||
    !transferId ||
    !supabaseServiceRole
  ) {
    return {
      ok: false,
      reason:
        "NOTIFICATION_INPUT_INVALID",
    };
  }

  const {
    error,
  } =
    await supabaseServiceRole
      .from(
        "notifications"
      )
      .insert({
        recipient_role:
          "business",

        recipient_id:
          recipientBusinessId,

        title:
          String(
            input?.title ||
            "Передача бизнеса"
          ).trim(),

        body:
          String(
            input?.body ||
            ""
          ).trim(),

        type:
          "business_ownership_transfer",

        related_type:
          "business_ownership_transfer",

        related_id:
          transferId,

        is_read:
          false,
      });

  if (error) {
    console.warn(
      "[AUTODEAR][BUSINESS_TRANSFER][NOTIFICATION_ERROR]",
      {
        transferId,
        recipientBusinessId,
        code:
          error.code ||
          null,
        message:
          error.message ||
          null,
      }
    );

    return {
      ok: false,
      reason:
        error.message ||
        "NOTIFICATION_CREATE_FAILED",
    };
  }

  return {
    ok: true,
  };
}


/*
 * Search only real eligible business accounts.
 */
app.get(
  "/api/business-directory/business-ownership/owners",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const auth =
        await getTransferAuth(req);

      if (!auth.userId) {
        return res.status(401).json({
          ok: false,
          error:
            auth.error,
        });
      }

      const currentAccount =
        await getActiveBusinessAccountForTransfer(
          auth.userId
        );

      if (!currentAccount) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_ACCOUNT_REQUIRED",

          message:
            "Для передачи бизнеса нужен активный бизнес-аккаунт: самозанятый, ИП или ООО.",
        });
      }

      const search =
        String(
          req.query?.q ||
          ""
        )
          .trim()
          .slice(
            0,
            80
          );

      let query =
        supabaseServiceRole
          .from(
            "business_accounts"
          )
          .select(
            [
              "id",
              "auth_user_id",
              "business_type",
              "business_name",
              "legal_name",
              "city",
              "status",
            ].join(",")
          )
          .eq(
            "status",
            "active"
          )
          .in(
            "business_type",
            BUSINESS_OWNERSHIP_TRANSFER_TYPES
          )
          .neq(
            "auth_user_id",
            auth.userId
          )
          .order(
            "business_name",
            {
              ascending:
                true,

              nullsFirst:
                false,
            }
          )
          .limit(
            100
          );

      if (search) {
        const safe =
          search
            .replace(
              /\\/g,
              "\\\\"
            )
            .replace(
              /"/g,
              '\\"'
            )
            .replace(
              /%/g,
              "\\%"
            )
            .replace(
              /_/g,
              "\\_"
            );

        const pattern =
          `*${safe}*`;

        query =
          query.or(
            [
              `business_name.ilike."${pattern}"`,
              `legal_name.ilike."${pattern}"`,
              `inn.ilike."${pattern}"`,
              `ogrn.ilike."${pattern}"`,
              `city.ilike."${pattern}"`,
            ].join(",")
          );
      }

      const {
        data,
        error,
      } =
        await query;

      if (error) {
        throw error;
      }

      return res.json({
        ok:
          true,

        owners:
          (
            Array.isArray(
              data
            )
              ? data
              : []
          ).map(
            mapTransferOwner
          ),
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_TRANSFER][OWNER_SEARCH_FATAL]",
        error
      );

      return res
        .status(
          Number(
            error?.statusCode ||
            500
          )
        )
        .json({
          ok:
            false,

          error:
            error?.message ||
            "BUSINESS_TRANSFER_OWNER_SEARCH_FATAL",
        });
    }
  }
);



/* BUSINESS_OWNERSHIP_TRANSFER_ACTIONS_API_V1 */

function businessOwnershipTransferActionHttpStatus(payload) {
  const code =
    String(
      payload?.error ||
      ""
    ).trim();

  if (!code) {
    return 500;
  }

  if (
    code ===
    "TRANSFER_INPUT_REQUIRED"
  ) {
    return 400;
  }

  if (
    code ===
    "BUSINESS_NOT_FOUND"
  ) {
    return 404;
  }

  if (
    code ===
      "TRANSFER_RECIPIENT_REQUIRED" ||
    code ===
      "TRANSFER_OWNER_REQUIRED" ||
    code.includes("NOT_RECIPIENT") ||
    code.includes("NOT_OWNER")
  ) {
    return 403;
  }

  if (
    [
      "TRANSFER_NOT_FOUND_OR_ALREADY_RESPONDED",
      "TRANSFER_EXPIRED",
      "BUSINESS_INACTIVE",
      "BUSINESS_OWNER_CHANGED",
      "TARGET_BUSINESS_ACCOUNT_NOT_ELIGIBLE",
    ].includes(code)
  ) {
    return 409;
  }

  if (
    [
      "BUSINESS_OWNER_UPDATE_FAILED",
      "TRANSFER_STATUS_UPDATE_FAILED",
    ].includes(code)
  ) {
    return 500;
  }

  return 500;
}


function normalizeBusinessOwnershipTransferRpcResult(
  data
) {
  if (
    data &&
    typeof data ===
      "object" &&
    !Array.isArray(data)
  ) {
    return data;
  }

  if (
    typeof data ===
      "string"
  ) {
    try {
      const parsed =
        JSON.parse(data);

      if (
        parsed &&
        typeof parsed ===
          "object" &&
        !Array.isArray(parsed)
      ) {
        return parsed;
      }
    } catch (_) {
      // fall through
    }
  }

  return {
    ok: false,
    error:
      "BUSINESS_TRANSFER_ACTION_INVALID_RESPONSE",
  };
}


async function executeBusinessOwnershipTransferActionRpc(
  functionName,
  transferId,
  actorUserId
) {
  const {
    data,
    error,
  } =
    await supabaseServiceRole.rpc(
      functionName,
      {
        p_transfer_id:
          transferId,
        p_actor_user_id:
          actorUserId,
      }
    );

  if (error) {
    throw error;
  }

  return normalizeBusinessOwnershipTransferRpcResult(
    data
  );
}


async function expireBusinessOwnershipTransfersInternal() {
  if (!supabaseServiceRole) {
    return {
      ok: false,
      error:
        "SUPABASE_NOT_CONFIGURED",
    };
  }

  const {
    data,
    error,
  } =
    await supabaseServiceRole.rpc(
      "autodear_expire_business_ownership_transfers"
    );

  if (error) {
    console.warn(
      "[AUTODEAR][BUSINESS_TRANSFER][EXPIRE_ERROR]",
      {
        code:
          error.code ||
          null,
        message:
          error.message ||
          null,
      }
    );

    return {
      ok: false,
      error:
        "BUSINESS_TRANSFER_EXPIRE_FAILED",
    };
  }

  const count =
    Number(data);

  return {
    ok: true,
    expiredCount:
      Number.isFinite(count)
        ? count
        : 0,
  };
}


/*
 * Execute atomic accept/reject/cancel action.
 */
/* BUSINESS_OWNERSHIP_TRANSFER_ACTION_NOTIFICATIONS_V2 */

async function notifyBusinessOwnershipTransferAction(
  input
) {
  const transferId =
    String(
      input?.transferId ||
      ""
    ).trim();

  const stationId =
    String(
      input?.stationId ||
      ""
    ).trim();

  const status =
    String(
      input?.status ||
      ""
    ).trim().toLowerCase();

  const fromOwnerId =
    String(
      input?.fromOwnerId ||
      ""
    ).trim();

  const toOwnerId =
    String(
      input?.toOwnerId ||
      ""
    ).trim();

  if (
    !supabaseServiceRole ||
    !transferId ||
    !stationId ||
    !fromOwnerId ||
    !toOwnerId
  ) {
    return {
      ok: false,
      reason:
        "NOTIFICATION_INPUT_INVALID",
    };
  }

  if (
    ![
      "accepted",
      "rejected",
      "cancelled",
    ].includes(status)
  ) {
    return {
      ok: false,
      reason:
        "NOTIFICATION_STATUS_UNSUPPORTED",
    };
  }

  try {
    const {
      data: station,
      error: stationError,
    } =
      await supabaseServiceRole
        .from("stations")
        .select(
          "id,name,legal_name,address,city"
        )
        .eq(
          "id",
          stationId
        )
        .maybeSingle();

    if (stationError) {
      throw stationError;
    }

    const stationName =
      String(
        station?.name ||
        station?.legal_name ||
        "Бизнес-карточка"
      ).trim();

    /*
     * Роль уведомления зависит от того,
     * владеет ли пользователь карточкой
     * в момент отправки события.
     *
     * accepted:
     *   новый владелец -> business
     *   бывший владелец -> user
     *
     * rejected/cancelled:
     *   отправитель -> business
     *   получатель -> user
     */

    /*
     * notifications.recipient_id для роли
     * "business" всегда является business_accounts.id.
     *
     * fromOwnerId / toOwnerId — это auth user ids,
     * поэтому сначала строим соответствие:
     *
     * auth_user_id -> business_accounts.id
     */
    const businessOwnerIds =
      Array.from(
        new Set(
          [
            fromOwnerId,
            toOwnerId,
          ]
            .map(
              (value) =>
                String(
                  value || ""
                ).trim()
            )
            .filter(Boolean)
        )
      );

    const {
      data: businessAccounts,
      error:
        businessAccountsError,
    } =
      await supabaseServiceRole
        .from(
          "business_accounts"
        )
        .select(
          "id,auth_user_id"
        )
        .in(
          "auth_user_id",
          businessOwnerIds
        )
        .eq(
          "status",
          "active"
        )
        .in(
          "business_type",
          BUSINESS_OWNERSHIP_TRANSFER_TYPES
        );

    if (
      businessAccountsError
    ) {
      throw businessAccountsError;
    }

    const businessAccountIdByAuthUserId =
      new Map(
        (
          Array.isArray(
            businessAccounts
          )
            ? businessAccounts
            : []
        ).map(
          (account) => [
            String(
              account?.auth_user_id ||
              ""
            ).trim(),
            String(
              account?.id ||
              ""
            ).trim(),
          ]
        )
      );

    const targets =
      status === "accepted"
        ? [
            {
              userId:
                toOwnerId,
              recipientRole:
                "business",
              title:
                "Передача бизнеса завершена",
              body:
                `Вы приняли передачу карточки «${stationName}». Теперь она находится в вашем управлении.`,
            },
            {
              userId:
                fromOwnerId,
              recipientRole:
                "user",
              title:
                "Бизнес передан",
              body:
                `Передача карточки «${stationName}» завершена. Управление карточкой передано новому владельцу.`,
            },
          ]
        : status === "rejected"
          ? [
              {
                userId:
                  fromOwnerId,
                recipientRole:
                  "business",
                title:
                  "Передача бизнеса отклонена",
                body:
                  `Запрос на передачу карточки «${stationName}» был отклонён получателем.`,
              },
              {
                userId:
                  toOwnerId,
                recipientRole:
                  "user",
                title:
                  "Запрос отклонён",
                body:
                  `Вы отклонили передачу карточки «${stationName}».`,
              },
            ]
          : [
              {
                userId:
                  fromOwnerId,
                recipientRole:
                  "business",
                title:
                  "Передача отменена",
                body:
                  `Вы отменили передачу карточки «${stationName}».`,
              },
              {
                userId:
                  toOwnerId,
                recipientRole:
                  "user",
                title:
                  "Передача бизнеса отменена",
                body:
                  `Запрос на передачу карточки «${stationName}» был отменён отправителем.`,
              },
            ];

    let notificationsCreated = 0;
    let pushSent = 0;
    let failed = 0;

    for (
      const target of targets
    ) {
      const userId =
        String(
          target?.userId ||
          ""
        ).trim();

      if (!userId) {
        failed += 1;
        continue;
      }

      /*
       * Сначала определяем реальный recipient_id.
       *
       * Для business это business_accounts.id.
       * Для user это auth user id.
       */
      const recipientId =
        target.recipientRole ===
        "business"
          ? (
              businessAccountIdByAuthUserId.get(
                userId
              ) ||
              ""
            )
          : userId;

      if (!recipientId) {
        failed += 1;

        console.warn(
          "[AUTODEAR][BUSINESS_TRANSFER][NOTIFICATION_RECIPIENT_NOT_FOUND]",
          {
            transferId,
            userId,
            recipientRole:
              target.recipientRole,
          }
        );

        continue;
      }

      /*
       * Сначала создаём запись в центре
       * уведомлений. Она не зависит от
       * наличия push-токена.
       */
      const {
        error:
          notificationError,
      } =
        await supabaseServiceRole
          .from("notifications")
          .insert({
            recipient_role:
              target.recipientRole,

            recipient_id:
              recipientId,

            title:
              target.title,

            body:
              target.body,

            type:
              "business_ownership_transfer",

            related_type:
              "business_ownership_transfer",

            related_id:
              transferId,

            is_read:
              false,
          });

      if (notificationError) {
        failed += 1;

        console.warn(
          "[AUTODEAR][BUSINESS_TRANSFER][NOTIFICATION_INSERT_ERROR]",
          {
            transferId,
            stationId,
            userId,
            recipientRole:
              target.recipientRole,
            code:
              notificationError.code ||
              null,
            message:
              notificationError.message ||
              null,
          }
        );
      } else {
        notificationsCreated += 1;
      }

      /*
       * Push-токены принадлежат auth user.
       * Для каждого получателя отправляем
       * отдельный push, чтобы recipient_role
       * соответствовал его рабочему контуру.
       */
      const {
        data: tokenRows,
        error:
          tokensError,
      } =
        await supabaseServiceRole
          .from("device_push_tokens")
          .select(
            "expo_push_token"
          )
          .eq(
            "user_id",
            userId
          )
          .eq(
            "is_active",
            true
          );

      if (tokensError) {
        failed += 1;

        console.warn(
          "[AUTODEAR][BUSINESS_TRANSFER][PUSH_TOKEN_ERROR]",
          {
            transferId,
            userId,
            code:
              tokensError.code ||
              null,
            message:
              tokensError.message ||
              null,
          }
        );

        continue;
      }

      const tokens =
        Array.from(
          new Set(
            (
              Array.isArray(
                tokenRows
              )
                ? tokenRows
                : []
            )
              .map(
                (row) =>
                  String(
                    row?.expo_push_token ||
                    ""
                  ).trim()
              )
              .filter(Boolean)
          )
        );

      if (!tokens.length) {
        continue;
      }

      try {
        const pushResult =
          await sendAutodearExpoPush({
            tokens,

            title:
              target.title,

            body:
              target.body,

            data: {
              recipient_role:
                target.recipientRole,

              type:
                "business_ownership_transfer",

              eventType:
                "business_ownership_transfer",

              category:
                "business",

              transferId,

              stationId,

              relatedType:
                "business_ownership_transfer",

              relatedId:
                transferId,

              route:
                target.recipientRole ===
                "business"
                  ? "/business/business-ownership-transfer"
                  : "/profile/notification-center",
            },
          });

        pushSent += Number(
          pushResult?.sent ||
          0
        );
      } catch (pushError) {
        failed += 1;

        console.warn(
          "[AUTODEAR][BUSINESS_TRANSFER][PUSH_SEND_ERROR]",
          {
            transferId,
            userId,
            message:
              pushError?.message ||
              String(pushError),
          }
        );
      }
    }

    console.log(
      "[AUTODEAR][BUSINESS_TRANSFER][ACTION_NOTIFIED]",
      {
        transferId,
        stationId,
        status,
        notificationsCreated,
        pushSent,
        failed,
      }
    );

    return {
      ok:
        failed === 0,
      notificationsCreated,
      pushSent,
      failed,
    };
  } catch (error) {
    console.warn(
      "[AUTODEAR][BUSINESS_TRANSFER][ACTION_NOTIFICATION_FATAL]",
      {
        transferId,
        stationId,
        status,
        message:
          error?.message ||
          String(error),
        code:
          error?.code ||
          null,
      }
    );

    return {
      ok: false,
      reason:
        "NOTIFICATION_CREATE_FAILED",
    };
  }
}


async function executeBusinessOwnershipTransferAction(
  req,
  res,
  functionName
) {
  try {
    if (
      !supabase ||
      !supabaseServiceRole
    ) {
      return res.status(500).json({
        ok: false,
        error:
          "SUPABASE_NOT_CONFIGURED",
      });
    }

    const auth =
      await getTransferAuth(req);

    if (!auth.userId) {
      return res.status(401).json({
        ok: false,
        error:
          auth.error,
      });
    }

    const transferId =
      String(
        req.params?.transferId ||
        ""
      ).trim();

    if (!transferId) {
      return res.status(400).json({
        ok: false,
        error:
          "TRANSFER_INPUT_REQUIRED",
      });
    }

    const result =
      await executeBusinessOwnershipTransferActionRpc(
        functionName,
        transferId,
        auth.userId
      );

    if (
      result?.ok !== true
    ) {
      return res
        .status(
          businessOwnershipTransferActionHttpStatus(
            result
          )
        )
        .json(result);
    }

    const notificationResult =
      await notifyBusinessOwnershipTransferAction(
        {
          transferId:
            result.transferId,
          stationId:
            result.stationId,
          fromOwnerId:
            result.fromOwnerId,
          toOwnerId:
            result.toOwnerId,
          status:
            result.status,
        }
      );

    if (
      !notificationResult.ok
    ) {
      const existingWarnings =
        Array.isArray(
          result.warnings
        )
          ? result.warnings
          : [];

      result.warnings = [
        ...existingWarnings,
        "NOTIFICATION_CREATE_FAILED",
      ];
    }


    return res.status(200).json(
      result
    );
  } catch (error) {
    console.error(
      "[AUTODEAR][BUSINESS_TRANSFER][ACTION_FATAL]",
      {
        functionName,
        transferId:
          req.params?.transferId ||
          null,
        message:
          error?.message ||
          String(error),
        code:
          error?.code ||
          null,
      }
    );

    return res.status(500).json({
      ok: false,
      error:
        "BUSINESS_TRANSFER_ACTION_RPC_FAILED",
    });
  }
}


/*
 * Accept transfer request.
 */
app.post(
  "/api/business-directory/business-ownership/transfers/:transferId/accept",
  async (req, res) => {
    return executeBusinessOwnershipTransferAction(
      req,
      res,
      "autodear_accept_business_ownership_transfer"
    );
  }
);


/*
 * Reject transfer request.
 */
app.post(
  "/api/business-directory/business-ownership/transfers/:transferId/reject",
  async (req, res) => {
    return executeBusinessOwnershipTransferAction(
      req,
      res,
      "autodear_reject_business_ownership_transfer"
    );
  }
);


/*
 * Cancel transfer request.
 */
app.post(
  "/api/business-directory/business-ownership/transfers/:transferId/cancel",
  async (req, res) => {
    return executeBusinessOwnershipTransferAction(
      req,
      res,
      "autodear_cancel_business_ownership_transfer"
    );
  }
);

/*
 * Create a transfer request.
 */
app.post(
  "/api/business-directory/business-ownership/transfers",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const auth =
        await getTransferAuth(req);

      if (!auth.userId) {
        return res.status(401).json({
          ok: false,
          error:
            auth.error,
        });
      }

      await expireBusinessOwnershipTransfersInternal();

      const stationId =
        String(
          req.body?.stationId ||
          ""
        ).trim();

      const targetOwnerId =
        String(
          req.body?.toOwnerId ||
          req.body?.targetUserId ||
          ""
        ).trim();

      const message =
        String(
          req.body?.message ||
          ""
        )
          .trim()
          .slice(
            0,
            1000
          );

      if (!stationId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_TRANSFER_STATION_REQUIRED",
        });
      }

      if (!targetOwnerId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_TRANSFER_TARGET_OWNER_REQUIRED",
        });
      }

      if (
        targetOwnerId ===
        auth.userId
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_TRANSFER_TARGET_SAME_OWNER",
        });
      }

      const currentAccount =
        await getActiveBusinessAccountForTransfer(
          auth.userId
        );

      if (!currentAccount) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_ACCOUNT_REQUIRED",

          message:
            "Для передачи бизнеса нужен активный бизнес-аккаунт: самозанятый, ИП или ООО.",
        });
      }

      const {
        data: station,
        error: stationError,
      } =
        await supabaseServiceRole
          .from(
            "stations"
          )
          .select(
            [
              "id",
              "name",
              "address",
              "city",
              "owner_id",
              "ownership_status",
              "is_active",
            ].join(",")
          )
          .eq(
            "id",
            stationId
          )
          .maybeSingle();

      if (stationError) {
        throw stationError;
      }

      if (!station) {
        return res.status(404).json({
          ok: false,
          error:
            "BUSINESS_NOT_FOUND",
        });
      }

      if (
        String(
          station.owner_id ||
          ""
        ).trim() !==
        auth.userId
      ) {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_TRANSFER_NOT_OWNER",

          message:
            "Передать бизнес может только текущий владелец карточки.",
        });
      }

      if (
        station.is_active ===
        false
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_INACTIVE",
        });
      }

      if (
        String(
          station.ownership_status ||
          ""
        ).trim() !==
        "claimed"
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_TRANSFER_ONLY_FOR_OWNED_CARD",

          message:
            "Передать можно только уже принадлежащую вам бизнес-карточку.",
        });
      }

      const targetAccount =
        await getActiveBusinessAccountForTransfer(
          targetOwnerId
        );

      if (!targetAccount) {
        return res.status(409).json({
          ok: false,
          error:
            "TARGET_BUSINESS_ACCOUNT_NOT_ELIGIBLE",

          message:
            "Получатель должен иметь активный бизнес-аккаунт: самозанятый, ИП или ООО.",
        });
      }

      const {
        data: pending,
        error: pendingError,
      } =
        await supabaseServiceRole
          .from(
            "business_ownership_transfers"
          )
          .select(
            "id,expires_at"
          )
          .eq(
            "station_id",
            stationId
          )
          .eq(
            "status",
            "pending"
          )
          .maybeSingle();

      if (pendingError) {
        throw pendingError;
      }

      if (pending) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_TRANSFER_ALREADY_PENDING",

          transferId:
            pending.id,

          expiresAt:
            pending.expires_at,
        });
      }

      const {
        data: transfer,
        error: insertError,
      } =
        await supabaseServiceRole
          .from(
            "business_ownership_transfers"
          )
          .insert({
            station_id:
              stationId,

            from_owner_id:
              auth.userId,

            to_owner_id:
              targetOwnerId,

            status:
              "pending",

            message:
              message ||
              null,
          })
          .select(
            [
              "id",
              "station_id",
              "from_owner_id",
              "to_owner_id",
              "status",
              "message",
              "created_at",
              "updated_at",
              "expires_at",
            ].join(",")
          )
          .maybeSingle();

      if (insertError) {
        if (
          String(
            insertError.code ||
            ""
          ) ===
          "23505"
        ) {
          return res.status(409).json({
            ok: false,
            error:
              "BUSINESS_TRANSFER_ALREADY_PENDING",
          });
        }

        throw insertError;
      }

      const senderName =
        currentAccount.business_name ||
        currentAccount.legal_name ||
        "Текущий владелец";

      const notification =
        await notifyBusinessOwnershipTransfer({
          recipientBusinessId:
            targetAccount.id,

          transferId:
            transfer.id,

          title:
            "Запрос на передачу бизнеса",

          body:
            `${senderName} предлагает передать вам карточку «${station.name || "Бизнес-карточка"}».`,
        });

      return res.status(201).json({
        ok:
          true,

        transfer,

        station: {
          id:
            station.id,

          name:
            station.name ||
            null,

          address:
            station.address ||
            null,

          city:
            station.city ||
            null,
        },

        fromOwner:
          mapTransferOwner(
            currentAccount
          ),

        toOwner:
          mapTransferOwner(
            targetAccount
          ),

        warnings:
          notification.ok
            ? []
            : [
                "NOTIFICATION_CREATE_FAILED",
              ],
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_TRANSFER][CREATE_FATAL]",
        error
      );

      return res
        .status(
          Number(
            error?.statusCode ||
            500
          )
        )
        .json({
          ok:
            false,

          error:
            error?.message ||
            "BUSINESS_TRANSFER_CREATE_FATAL",
        });
    }
  }
);


/*
 * List incoming / outgoing transfers.
 */
app.get(
  "/api/business-directory/business-ownership/transfers",
  async (req, res) => {
    try {
      if (
        !supabase ||
        !supabaseServiceRole
      ) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const auth =
        await getTransferAuth(req);

      if (!auth.userId) {
        return res.status(401).json({
          ok: false,
          error:
            auth.error,
        });
      }

      await expireBusinessOwnershipTransfersInternal();

      let query =
        supabaseServiceRole
          .from(
            "business_ownership_transfers"
          )
          .select(
            [
              "id",
              "station_id",
              "from_owner_id",
              "to_owner_id",
              "status",
              "message",
              "created_at",
              "updated_at",
              "expires_at",
              "responded_at",
              "accepted_by_user_id",
              "rejected_by_user_id",
              "cancelled_by_user_id",
            ].join(",")
          )
          .order(
            "created_at",
            {
              ascending:
                false,
            }
          )
          .limit(
            100
          );

      const direction =
        String(
          req.query?.direction ||
          "all"
        )
          .trim()
          .toLowerCase();

      if (
        direction ===
        "incoming"
      ) {
        query =
          query.eq(
            "to_owner_id",
            auth.userId
          );

      } else if (
        direction ===
        "outgoing"
      ) {
        query =
          query.eq(
            "from_owner_id",
            auth.userId
          );

      } else {
        query =
          query.or(
            `from_owner_id.eq.${auth.userId},to_owner_id.eq.${auth.userId}`
          );
      }

      const status =
        String(
          req.query?.status ||
          ""
        )
          .trim()
          .toLowerCase();

      if (
        [
          "pending",
          "accepted",
          "rejected",
          "cancelled",
          "expired",
        ].includes(
          status
        )
      ) {
        query =
          query.eq(
            "status",
            status
          );
      }

      const {
        data: rows,
        error,
      } =
        await query;

      if (error) {
        throw error;
      }

      const list =
        Array.isArray(
          rows
        )
          ? rows
          : [];

      const stationIds =
        [
          ...new Set(
            list
              .map(
                (item) =>
                  String(
                    item?.station_id ||
                    ""
                  ).trim()
              )
              .filter(Boolean)
          ),
        ];

      const ownerIds =
        [
          ...new Set(
            list
              .flatMap(
                (item) => [
                  item?.from_owner_id,
                  item?.to_owner_id,
                ]
              )
              .map(
                (value) =>
                  String(
                    value ||
                    ""
                  ).trim()
              )
              .filter(Boolean)
          ),
        ];

      const [
        stationsResult,
        ownersResult,
      ] =
        await Promise.all([
          stationIds.length
            ? supabaseServiceRole
                .from(
                  "stations"
                )
                .select(
                  [
                    "id",
                    "name",
                    "address",
                    "city",
                    "phone",
                    "photo_url",
                    "owner_id",
                    "ownership_status",
                    "is_active",
                  ].join(",")
                )
                .in(
                  "id",
                  stationIds
                )
            : Promise.resolve({
                data: [],
                error: null,
              }),

          ownerIds.length
            ? supabaseServiceRole
                .from(
                  "business_accounts"
                )
                .select(
                  [
                    "id",
                    "auth_user_id",
                    "business_type",
                    "business_name",
                    "legal_name",
                    "city",
                    "status",
                  ].join(",")
                )
                .in(
                  "auth_user_id",
                  ownerIds
                )
            : Promise.resolve({
                data: [],
                error: null,
              }),
        ]);

      if (
        stationsResult.error
      ) {
        throw stationsResult.error;
      }

      if (
        ownersResult.error
      ) {
        throw ownersResult.error;
      }

      const stationById =
        new Map(
          (
            stationsResult.data ||
            []
          ).map(
            (item) => [
              String(
                item.id
              ),
              item,
            ]
          )
        );

      const ownerByAuthId =
        new Map(
          (
            ownersResult.data ||
            []
          ).map(
            (item) => [
              String(
                item.auth_user_id
              ),
              item,
            ]
          )
        );

      return res.json({
        ok:
          true,

        transfers:
          list.map(
            (item) => ({
              ...item,

              direction:
                String(
                  item.to_owner_id
                ) ===
                auth.userId
                  ? "incoming"
                  : "outgoing",

              station:
                stationById.get(
                  String(
                    item.station_id
                  )
                ) ||
                null,

              fromOwner:
                mapTransferOwner(
                  ownerByAuthId.get(
                    String(
                      item.from_owner_id
                    )
                  )
                ),

              toOwner:
                mapTransferOwner(
                  ownerByAuthId.get(
                    String(
                      item.to_owner_id
                    )
                  )
                ),
            })
          ),
      });

    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_TRANSFER][LIST_FATAL]",
        error
      );

      return res
        .status(
          Number(
            error?.statusCode ||
            500
          )
        )
        .json({
          ok:
            false,

          error:
            error?.message ||
            "BUSINESS_TRANSFER_LIST_FATAL",
        });
    }
  }
);


/*
 * Validate a paper confirmation code.
 *
 * This stage intentionally DOES NOT assign owner_id yet.
 * The final transfer will be performed by one atomic
 * PostgreSQL RPC in the next foundation stage.
 */
app.post(
  "/api/business-directory/claim/validate-code",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const user =
        authResult?.user || null;

      const userId =
        String(
          user?.id || ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const stationId =
        String(
          req.body?.stationId ||
          ""
        ).trim();

      const code =
        String(
          req.body?.code ||
          ""
        ).trim();

      if (
        !stationId ||
        !code
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CODE_REQUIRED",
        });
      }

      const codeDigest =
        digestBusinessListingClaimCode(
          code
        );

      const {
        data: station,
        error: stationError,
      } = await supabase
        .from("stations")
        .select(
          "id,owner_id,ownership_status,created_source"
        )
        .eq(
          "id",
          stationId
        )
        .is(
          "owner_id",
          null
        )
        .eq(
          "created_source",
          "autodear_staff"
        )
        .eq(
          "ownership_status",
          "unclaimed"
        )
        .maybeSingle();

      if (stationError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_LOOKUP_FAILED",
        });
      }

      if (!station) {
        return res.status(409).json({
          ok: false,
          error:
            "BUSINESS_LISTING_NOT_CLAIMABLE",
        });
      }

      const {
        data: claimCode,
        error: codeError,
      } = await supabase
        .from(
          "business_listing_claim_codes"
        )
        .select(
          "id,station_id,status,expires_at"
        )
        .eq(
          "station_id",
          stationId
        )
        .eq(
          "code_digest",
          codeDigest
        )
        .eq(
          "status",
          "active"
        )
        .maybeSingle();

      if (codeError) {
        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CODE_LOOKUP_FAILED",
        });
      }

      if (!claimCode) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CODE_INVALID",
        });
      }

      if (
        claimCode.expires_at &&
        Date.parse(
          claimCode.expires_at
        ) <= Date.now()
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CODE_EXPIRED",
        });
      }

      return res.json({
        ok: true,
        valid: true,
        stationId,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][CODE_VALIDATE_FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "BUSINESS_LISTING_CODE_VALIDATE_FATAL",
      });
    }
  }
);



/*
 * ============================================================
 * BUSINESS LISTING ATOMIC CODE CLAIM
 * ============================================================
 *
 * Backend authenticates the user and calculates HMAC.
 * PostgreSQL performs the ownership transfer atomically.
 */
app.post(
  "/api/business-directory/claim/by-code",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const authResult =
        await resolveAuthenticatedUser(
          req
        );

      const user =
        authResult?.user || null;

      const userId =
        String(
          user?.id || ""
        ).trim();

      if (!userId) {
        return res.status(401).json({
          ok: false,
          error:
            authResult?.error ||
            "AUTH_REQUIRED",
        });
      }

      const {
        data: profile,
        error: profileError,
      } = await supabase
        .from("profiles")
        .select(
          "id,auth_user_id,role"
        )
        .or(
          `auth_user_id.eq.${userId},id.eq.${userId}`
        )
        .limit(1)
        .maybeSingle();

      if (profileError) {
        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][ATOMIC_CLAIM_PROFILE_ERROR]",
          {
            code:
              profileError.code ||
              null,
            message:
              profileError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_CLAIM_PROFILE_LOOKUP_FAILED",
        });
      }

      const role =
        String(
          profile?.role || ""
        )
          .trim()
          .toLowerCase();

      if (role !== "business") {
        return res.status(403).json({
          ok: false,
          error:
            "BUSINESS_PROFILE_REQUIRED",
        });
      }

      const stationId =
        String(
          req.body?.stationId ||
          ""
        ).trim();

      const code =
        String(
          req.body?.code ||
          ""
        ).trim();

      if (!stationId) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_ID_REQUIRED",
        });
      }

      if (!code) {
        return res.status(400).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CODE_REQUIRED",
        });
      }

      const codeDigest =
        digestBusinessListingClaimCode(
          code
        );

      const {
        data: result,
        error: rpcError,
      } = await supabase.rpc(
        "claim_business_listing_by_code",
        {
          p_station_id:
            stationId,

          p_owner_id:
            userId,

          p_claimed_by_user_id:
            userId,

          p_code_digest:
            codeDigest,
        }
      );

      if (rpcError) {
        console.error(
          "[AUTODEAR][BUSINESS_DIRECTORY][ATOMIC_CLAIM_RPC_ERROR]",
          {
            code:
              rpcError.code ||
              null,
            message:
              rpcError.message ||
              null,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "BUSINESS_LISTING_CLAIM_FAILED",
        });
      }

      if (
        !result ||
        result.ok !== true
      ) {
        const errorCode =
          String(
            result?.error ||
            "BUSINESS_LISTING_CLAIM_FAILED"
          );

        const conflictErrors =
          new Set([
            "BUSINESS_LISTING_NOT_CLAIMABLE",
            "BUSINESS_LISTING_ALREADY_CLAIMED",
          ]);

        const codeErrors =
          new Set([
            "BUSINESS_LISTING_CODE_INVALID",
            "BUSINESS_LISTING_CODE_EXPIRED",
          ]);

        const status =
          conflictErrors.has(
            errorCode
          )
            ? 409
            : codeErrors.has(
                errorCode
              )
              ? 400
              : 400;

        return res
          .status(status)
          .json({
            ok: false,
            error:
              errorCode,
          });
      }

        /*
         * CLAIM_ENABLE_ONLINE_BOOKING_V6
         *
         * После успешного подтверждения владельца
         * включаем онлайн-запись для этой карточки.
         *
         * Сам claim уже успешно выполнен,
         * поэтому ошибка включения записи
         * только логируется и не отменяет claim.
         */
        const claimedStationId =
          String(
            result.stationId ||
            stationId
          ).trim();

        const claimedOwnerId =
          String(
            result.ownerId ||
            userId
          ).trim();

        const {
          data: bookingEnabledStation,
          error: bookingEnableError,
        } = await supabase
          .from("stations")
          .update({
            online_booking_enabled:
              true,
          })
          .eq(
            "id",
            claimedStationId
          )
          .eq(
            "owner_id",
            claimedOwnerId
          )
          .eq(
            "ownership_status",
            "claimed"
          )
          .select(
            "id,online_booking_enabled"
          )
          .maybeSingle();

        if (
          bookingEnableError ||
          !bookingEnabledStation ||
          bookingEnabledStation.online_booking_enabled !== true
        ) {
          console.error(
            "[AUTODEAR][BUSINESS_DIRECTORY][CLAIM_ENABLE_ONLINE_BOOKING_ERROR]",
            {
              stationId:
                claimedStationId,
              ownerId:
                claimedOwnerId,
              code:
                bookingEnableError?.code ||
                null,
              message:
                bookingEnableError?.message ||
                null,
            }
          );
        }
      return res.json({
        ok: true,

        listing: {
          id:
            result.stationId ||
            stationId,

          ownerId:
            result.ownerId ||
            userId,

          ownershipStatus:
            result.ownershipStatus ||
            "claimed",

          claimedAt:
            result.claimedAt ||
            null,
        },
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][BUSINESS_DIRECTORY][ATOMIC_CLAIM_FATAL]",
        {
          status,
          message:
            error?.message ||
            String(error),
        }
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "BUSINESS_LISTING_CLAIM_FATAL",
      });
    }
  }
);


async function requireAdsAuthUser(req) {
  if (!supabaseAuth) {
    const error = new Error(
      "SUPABASE_AUTH_NOT_CONFIGURED"
    );
    error.statusCode = 500;
    throw error;
  }

  const authorization = String(
    req.headers?.authorization || ""
  ).trim();

  const match =
    authorization.match(/^Bearer\s+(.+)$/i);

  const token =
    match?.[1]
      ? String(match[1]).trim()
      : "";

  if (!token) {
    const error = new Error(
      "ADS_AUTH_REQUIRED"
    );
    error.statusCode = 401;
    throw error;
  }

  const {
    data,
    error: authError,
  } = await supabaseAuth.auth.getUser(token);

  if (
    authError ||
    !data?.user?.id
  ) {
    const error = new Error(
      "ADS_AUTH_INVALID"
    );
    error.statusCode = 401;
    throw error;
  }

  return data.user;
}


function getAdsStaffRole(user) {
  const protectedRole =
    String(
      user?.app_metadata?.role ||
      ""
    )
      .trim()
      .toLowerCase();

  const compatibilityRole =
    String(
      user?.user_metadata?.role ||
      ""
    )
      .trim()
      .toLowerCase();

  const role =
    protectedRole ||
    compatibilityRole;

  return [
    "admin",
    "director",
    "developer",
  ].includes(role)
    ? role
    : "";
}


async function getAdsAdvertiserActivation(
  ownerId
) {
  const normalizedOwnerId =
    String(ownerId || "").trim();

  if (!normalizedOwnerId) {
    return false;
  }

  if (!supabase) {
    throw new Error(
      "SUPABASE_NOT_CONFIGURED"
    );
  }

  const {
    data,
    error,
  } = await supabase
    .from("ads_wallet_transactions")
    .select("id")
    .eq(
      "owner_id",
      normalizedOwnerId
    )
    .eq(
      "type",
      "payment"
    )
    .eq(
      "status",
      "confirmed"
    )
    .gte(
      "amount_kopecks",
      50000
    )
    .limit(1);

  if (error) {
    console.error(
      "[AUTODEAR][ADS][ACTIVATION_CHECK_ERROR]",
      {
        ownerId:
          normalizedOwnerId,
        code:
          error.code,
        message:
          error.message,
      }
    );

    throw new Error(
      "ADS_ACTIVATION_CHECK_ERROR"
    );
  }

  return (
    Array.isArray(data) &&
    data.length > 0
  );
}


async function requireAdsActivatedUser(
  req
) {
  const user =
    await requireAdsAuthUser(req);

  const staffRole =
    getAdsStaffRole(user);

  if (staffRole) {
    return {
      user,
      activated: true,
      staffRole,
    };
  }

  const activated =
    await getAdsAdvertiserActivation(
      user.id
    );

  if (!activated) {
    const error =
      new Error(
        "ADS_ADVERTISER_NOT_ACTIVATED"
      );

    error.statusCode = 403;

    throw error;
  }

  return {
    user,
    activated: true,
    staffRole: "",
  };
}

async function requireAdsStaffUser(req) {
  const user =
    await requireAdsAuthUser(req);

  const role =
    getAdsStaffRole(user);

  if (!role) {
    const error =
      new Error(
        "ADS_STAFF_ACCESS_REQUIRED"
      );

    error.statusCode = 403;
    throw error;
  }

  return {
    user,
    role,
  };
}


function normalizeAdsInteger(value) {
  const number = Number(value || 0);

  if (
    !Number.isFinite(number) ||
    number < 0
  ) {
    return 0;
  }

  return Math.round(number);
}


function normalizeAdsStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return [
    ...new Set(
      value
        .map((item) =>
          String(item || "").trim()
        )
        .filter(Boolean)
    ),
  ];
}



function mapAdsPlacementRow(row) {
  return {
    id: row.id,
    campaignId: row.campaign_id,

    format: row.format,
    title: row.title || "",
    status: row.status,

    billingModel:
      row.billing_model || "cpc",

    pricePerClickKopecks:
      Number(
        row.price_per_click_kopecks || 0
      ),

    pricePerThousandImpressionsKopecks:
      Number(
        row
          .price_per_thousand_impressions_kopecks ||
        0
      ),

    pricePerViewKopecks:
      row.price_per_view_kopecks == null
        ? undefined
        : Number(
            row.price_per_view_kopecks
          ),

    billableVideoEvent:
      row.billable_video_event ||
      undefined,

    budgetLimitKopecks:
      Number(
        row.budget_limit_kopecks || 0
      ),

    dailyLimitKopecks:
      Number(
        row.daily_limit_kopecks || 0
      ),

    destinationUrl:
      row.destination_url || "",

    ctaText:
      row.cta_text || "",

    imageUri:
      row.image_uri || null,

    videoUri:
      row.video_uri || null,

    creative:
      row.creative &&
      typeof row.creative === "object"
        ? row.creative
        : {},

    settings:
      row.settings &&
      typeof row.settings === "object"
        ? row.settings
        : {},

    createdAt:
      row.created_at,

    updatedAt:
      row.updated_at,
  };
}


function mapAdsCampaignRow(
  row,
  placements = []
) {
  return {
    id: row.id,
    ownerId: row.owner_id,

    name: row.name || "",
    clientName:
      row.client_name || "",

    status: row.status,

    totalBudgetKopecks:
      Number(
        row.total_budget_kopecks || 0
      ),

    dailyBudgetKopecks:
      Number(
        row.daily_budget_kopecks || 0
      ),

    startsAt:
      row.starts_at || null,

    endsAt:
      row.ends_at || null,

    cityIds:
      normalizeAdsStringArray(
        row.city_ids
      ),

    placements:
      placements.map(
        mapAdsPlacementRow
      ),

    createdAt:
      row.created_at,

    updatedAt:
      row.updated_at,
  };
}


async function loadAdsCampaignPlacements(
  ownerId,
  campaignIds
) {
  if (
    !Array.isArray(campaignIds) ||
    campaignIds.length === 0
  ) {
    return new Map();
  }

  const {
    data,
    error,
  } = await supabase
    .from("ads_placements")
    .select("*")
    .eq("owner_id", ownerId)
    .in("campaign_id", campaignIds)
    .order(
      "created_at",
      {
        ascending: true,
      }
    );

  if (error) {
    throw new Error(
      `ADS_PLACEMENTS_LOAD_ERROR:${error.message}`
    );
  }

  const byCampaign =
    new Map();

  for (const row of data || []) {
    const campaignId =
      String(
        row.campaign_id || ""
      );

    const current =
      byCampaign.get(campaignId) ||
      [];

    current.push(row);

    byCampaign.set(
      campaignId,
      current
    );
  }

  return byCampaign;
}


// ------------------------------------------------------------
// UPLOAD ADS CREATIVE IMAGE
// ------------------------------------------------------------

app.post(
  "/api/ads/campaigns/:campaignId/creative-image",
  adsCreativeUpload.single("file"),
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error: "SUPABASE_NOT_CONFIGURED",
        });
      }

      const user =
        await requireAdsAuthUser(req);

      const ownerId =
        String(user.id);

      const campaignId =
        String(
          req.params?.campaignId || ""
        ).trim();

      if (!campaignId) {
        return res.status(400).json({
          ok: false,
          error: "ADS_CAMPAIGN_ID_REQUIRED",
        });
      }

      const {
        data: campaign,
        error: campaignError,
      } = await supabase
        .from("ads_campaigns")
        .select("id,owner_id,status")
        .eq("id", campaignId)
        .eq("owner_id", ownerId)
        .maybeSingle();

      if (campaignError) {
        console.error(
          "[AUTODEAR][ADS][CREATIVE_CAMPAIGN_LOAD_ERROR]",
          campaignError
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_CREATIVE_CAMPAIGN_LOAD_ERROR",
        });
      }

      if (!campaign) {
        return res.status(404).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_NOT_FOUND",
        });
      }

      const file =
        req.file;

      if (!file?.buffer?.length) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CREATIVE_FILE_REQUIRED",
        });
      }

      const mimeType =
        String(
          file.mimetype || ""
        ).toLowerCase();

      const extensionByMime = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
      };

      const extension =
        extensionByMime[mimeType];

      if (!extension) {
        return res.status(415).json({
          ok: false,
          error:
            "ADS_CREATIVE_IMAGE_TYPE_UNSUPPORTED",
        });
      }

      const bucket =
        "ads-creatives";

      /*
       * Bucket создаётся один раз.
       * Дальше этот блок просто увидит,
       * что он уже существует.
       */
      const {
        data: buckets,
        error: bucketListError,
      } =
        await supabase.storage
          .listBuckets();

      if (bucketListError) {
        throw new Error(
          `ADS_CREATIVE_BUCKET_LIST_ERROR:${bucketListError.message}`
        );
      }

      const bucketExists =
        (buckets || []).some(
          (item) =>
            item.name === bucket
        );

      if (!bucketExists) {
        const {
          error: createBucketError,
        } =
          await supabase.storage
            .createBucket(
              bucket,
              {
                public: true,
                fileSizeLimit:
                  8 * 1024 * 1024,
                allowedMimeTypes: [
                  "image/jpeg",
                  "image/png",
                  "image/webp",
                ],
              }
            );

        if (createBucketError) {
          throw new Error(
            `ADS_CREATIVE_BUCKET_CREATE_ERROR:${createBucketError.message}`
          );
        }
      }

      const storagePath =
        `${ownerId}/${campaignId}/creative-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 10)}.${extension}`;

      const {
        error: uploadError,
      } =
        await supabase.storage
          .from(bucket)
          .upload(
            storagePath,
            file.buffer,
            {
              contentType:
                mimeType,
              cacheControl:
                "3600",
              upsert: false,
            }
          );

      if (uploadError) {
        throw new Error(
          `ADS_CREATIVE_UPLOAD_ERROR:${uploadError.message}`
        );
      }

      const {
        data: publicData,
      } =
        supabase.storage
          .from(bucket)
          .getPublicUrl(
            storagePath
          );

      const imageUrl =
        String(
          publicData?.publicUrl ||
          ""
        ).trim();

      if (!imageUrl) {
        throw new Error(
          "ADS_CREATIVE_PUBLIC_URL_MISSING"
        );
      }

      console.log(
        "[AUTODEAR][ADS][CREATIVE_UPLOADED]",
        {
          ownerId,
          campaignId,
          bucket,
          storagePath,
          bytes:
            file.buffer.length,
          mimeType,
        }
      );

      return res.json({
        ok: true,
        imageUrl,
        bucket,
        storagePath,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][ADS][CREATIVE_UPLOAD_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_CREATIVE_UPLOAD_FATAL",
      });
    }
  }
);


// ------------------------------------------------------------
// ADS STAFF MODERATION
// ------------------------------------------------------------

app.get(
  "/api/ads/moderation/campaigns",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const {
        user,
        role,
      } =
        await requireAdsStaffUser(req);

      const {
        data: rows,
        error,
      } = await supabase
        .from("ads_campaigns")
        .select("*")
        .eq(
          "status",
          "moderation"
        )
        .order(
          "updated_at",
          {
            ascending: true,
          }
        );

      if (error) {
        console.error(
          "[AUTODEAR][ADS][MODERATION_LIST_ERROR]",
          {
            moderatorId:
              user.id,
            role,
            code:
              error.code,
            message:
              error.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_MODERATION_LIST_ERROR",
        });
      }

      const campaignIds =
        (rows || []).map(
          (row) => row.id
        );

      /*
       * Staff moderation deliberately loads
       * placements without owner filtering,
       * because the queue contains campaigns
       * belonging to many advertisers.
       */
      const {
        data: placementRows,
        error:
          placementLoadError,
      } = campaignIds.length
        ? await supabase
            .from(
              "ads_placements"
            )
            .select("*")
            .in(
              "campaign_id",
              campaignIds
            )
            .order(
              "created_at",
              {
                ascending: true,
              }
            )
        : {
            data: [],
            error: null,
          };

      if (placementLoadError) {
        console.error(
          "[AUTODEAR][ADS][MODERATION_PLACEMENTS_LOAD_ERROR]",
          {
            moderatorId:
              user.id,
            role,
            code:
              placementLoadError.code,
            message:
              placementLoadError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_MODERATION_PLACEMENTS_LOAD_ERROR",
        });
      }

      const byCampaign =
        new Map();

      for (
        const row
        of placementRows || []
      ) {
        const campaignId =
          String(
            row.campaign_id || ""
          );

        const current =
          byCampaign.get(
            campaignId
          ) || [];

        current.push(row);

        byCampaign.set(
          campaignId,
          current
        );
      }

      const campaigns =
        (rows || []).map(
          (row) =>
            mapAdsCampaignRow(
              row,
              byCampaign.get(
                row.id
              ) || []
            )
        );

      return res.json({
        ok: true,
        moderator: {
          id:
            String(user.id),
          role,
        },
        campaigns,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][ADS][MODERATION_LIST_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_MODERATION_LIST_FATAL",
      });
    }
  }
);


app.get(
  "/api/ads/moderation/campaigns/:campaignId",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const {
        user,
        role,
      } =
        await requireAdsStaffUser(req);

      const campaignId =
        String(
          req.params
            ?.campaignId ||
          ""
        ).trim();

      if (!campaignId) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_ID_REQUIRED",
        });
      }

      const {
        data: campaign,
        error,
      } = await supabase
        .from("ads_campaigns")
        .select("*")
        .eq(
          "id",
          campaignId
        )
        .maybeSingle();

      if (error) {
        return res.status(500).json({
          ok: false,
          error:
            "ADS_MODERATION_CAMPAIGN_LOAD_ERROR",
        });
      }

      if (!campaign) {
        return res.status(404).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_NOT_FOUND",
        });
      }

      const {
        data: placements,
        error:
          placementsError,
      } = await supabase
        .from("ads_placements")
        .select("*")
        .eq(
          "campaign_id",
          campaignId
        )
        .order(
          "created_at",
          {
            ascending: true,
          }
        );

      if (placementsError) {
        return res.status(500).json({
          ok: false,
          error:
            "ADS_MODERATION_PLACEMENTS_LOAD_ERROR",
        });
      }

      console.log(
        "[AUTODEAR][ADS][MODERATION_CAMPAIGN_OPENED]",
        {
          moderatorId:
            user.id,
          role,
          campaignId,
        }
      );

      return res.json({
        ok: true,
        campaign:
          mapAdsCampaignRow(
            campaign,
            placements || []
          ),
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_MODERATION_CAMPAIGN_FATAL",
      });
    }
  }
);


async function applyAdsModerationDecision({
  campaignId,
  moderatorId,
  moderatorRole,
  decision,
  comment,
}) {
  const allowed =
    new Set([
      "approve",
      "changes",
      "reject",
    ]);

  if (!allowed.has(decision)) {
    const error =
      new Error(
        "ADS_MODERATION_DECISION_INVALID"
      );

    error.statusCode = 400;
    throw error;
  }

  const {
    data: campaign,
    error: loadError,
  } = await supabase
    .from("ads_campaigns")
    .select("*")
    .eq(
      "id",
      campaignId
    )
    .maybeSingle();

  if (loadError) {
    throw new Error(
      `ADS_MODERATION_CAMPAIGN_LOAD_ERROR:${loadError.message}`
    );
  }

  if (!campaign) {
    const error =
      new Error(
        "ADS_CAMPAIGN_NOT_FOUND"
      );

    error.statusCode = 404;
    throw error;
  }

  if (
    String(
      campaign.status || ""
    ) !== "moderation"
  ) {
    const error =
      new Error(
        "ADS_CAMPAIGN_NOT_IN_MODERATION"
      );

    error.statusCode = 409;
    throw error;
  }

  const cleanComment =
    String(
      comment || ""
    ).trim();

  if (
    (
      decision === "changes" ||
      decision === "reject"
    ) &&
    !cleanComment
  ) {
    const error =
      new Error(
        "ADS_MODERATION_COMMENT_REQUIRED"
      );

    error.statusCode = 400;
    throw error;
  }

  /*
   * Existing campaign status model:
   * approve -> active
   * changes -> draft
   * reject  -> rejected
   *
   * Placement statuses follow the same
   * operational state.
   */
  const campaignStatus =
    decision === "approve"
      ? "active"
      : decision === "changes"
        ? "draft"
        : "rejected";

  const placementStatus =
    decision === "approve"
      ? "active"
      : decision === "changes"
        ? "draft"
        : "rejected";

  const {
    error: placementError,
  } = await supabase
    .from("ads_placements")
    .update({
      status:
        placementStatus,
    })
    .eq(
      "campaign_id",
      campaignId
    );

  if (placementError) {
    throw new Error(
      `ADS_MODERATION_PLACEMENT_UPDATE_ERROR:${placementError.message}`
    );
  }

  const {
    data: updatedCampaign,
    error: campaignError,
  } = await supabase
    .from("ads_campaigns")
    .update({
      status:
        campaignStatus,
    })
    .eq(
      "id",
      campaignId
    )
    .select("*")
    .maybeSingle();

  if (campaignError) {
    throw new Error(
      `ADS_MODERATION_CAMPAIGN_UPDATE_ERROR:${campaignError.message}`
    );
  }

  console.log(
    "[AUTODEAR][ADS][MODERATION_DECISION]",
    {
      moderatorId,
      moderatorRole,
      campaignId,
      decision,
      comment:
        cleanComment,
      campaignStatus,
    }
  );

  return updatedCampaign;
}


app.post(
  "/api/ads/moderation/campaigns/:campaignId/decision",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const {
        user,
        role,
      } =
        await requireAdsStaffUser(req);

      const campaignId =
        String(
          req.params
            ?.campaignId ||
          ""
        ).trim();

      const decision =
        String(
          req.body?.decision ||
          ""
        )
          .trim()
          .toLowerCase();

      const comment =
        String(
          req.body?.comment ||
          ""
        ).trim();

      if (!campaignId) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_ID_REQUIRED",
        });
      }

      const updatedCampaign =
        await applyAdsModerationDecision({
          campaignId,
          moderatorId:
            String(user.id),
          moderatorRole:
            role,
          decision,
          comment,
        });

      const {
        data: placements,
        error:
          placementsError,
      } = await supabase
        .from("ads_placements")
        .select("*")
        .eq(
          "campaign_id",
          campaignId
        )
        .order(
          "created_at",
          {
            ascending: true,
          }
        );

      if (placementsError) {
        throw new Error(
          `ADS_MODERATION_PLACEMENTS_LOAD_ERROR:${placementsError.message}`
        );
      }

      return res.json({
        ok: true,
        decision,
        comment,
        campaign:
          mapAdsCampaignRow(
            updatedCampaign,
            placements || []
          ),
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode ||
          500
        );

      console.error(
        "[AUTODEAR][ADS][MODERATION_DECISION_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_MODERATION_DECISION_FATAL",
      });
    }
  }
);


// ------------------------------------------------------------
// LIST CAMPAIGNS
// ------------------------------------------------------------

app.get(
  "/api/ads/campaigns",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const user =
        await requireAdsAuthUser(req);

      const ownerId =
        String(user.id);

      const {
        data: rows,
        error,
      } = await supabase
        .from("ads_campaigns")
        .select("*")
        .eq(
          "owner_id",
          ownerId
        )
        .order(
          "created_at",
          {
            ascending: false,
          }
        );

      if (error) {
        console.error(
          "[AUTODEAR][ADS][CAMPAIGNS_LIST_ERROR]",
          {
            ownerId,
            code: error.code,
            message:
              error.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_CAMPAIGNS_LIST_ERROR",
        });
      }

      const campaignIds =
        (rows || []).map(
          (row) => row.id
        );

      const placements =
        await loadAdsCampaignPlacements(
          ownerId,
          campaignIds
        );

      const campaigns =
        (rows || []).map(
          (row) =>
            mapAdsCampaignRow(
              row,
              placements.get(
                row.id
              ) || []
            )
        );

      return res.json({
        ok: true,
        campaigns,
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][ADS][CAMPAIGNS_LIST_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_CAMPAIGNS_LIST_FATAL",
      });
    }
  }
);


// ------------------------------------------------------------
// CREATE CAMPAIGN
// ------------------------------------------------------------

app.post(
  "/api/ads/campaigns",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

        const {
          user,
        } =
          await requireAdsActivatedUser(
            req
          );

      const ownerId =
        String(user.id);

      const id =
        String(
          req.body?.id || ""
        ).trim();

      if (!id) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_ID_REQUIRED",
        });
      }

      const name =
        String(
          req.body?.name || ""
        ).trim() ||
        "Новая кампания";

      const payload = {
        id,
        owner_id:
          ownerId,

        name,

        client_name:
          String(
            req.body?.clientName ||
            ""
          ).trim(),

        status:
          "draft",

        total_budget_kopecks:
          normalizeAdsInteger(
            req.body
              ?.totalBudgetKopecks
          ),

        daily_budget_kopecks:
          normalizeAdsInteger(
            req.body
              ?.dailyBudgetKopecks
          ),

        starts_at:
          req.body?.startsAt ||
          null,

        ends_at:
          req.body?.endsAt ||
          null,

        city_ids:
          normalizeAdsStringArray(
            req.body?.cityIds
          ),
      };

      const {
        data,
        error,
      } = await supabase
        .from("ads_campaigns")
        .insert(payload)
        .select("*")
        .single();

      if (error) {
        console.error(
          "[AUTODEAR][ADS][CAMPAIGN_CREATE_ERROR]",
          {
            ownerId,
            id,
            code: error.code,
            message:
              error.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            error.code === "23505"
              ? "ADS_CAMPAIGN_ALREADY_EXISTS"
              : "ADS_CAMPAIGN_CREATE_ERROR",
        });
      }

      return res.status(201).json({
        ok: true,
        campaign:
          mapAdsCampaignRow(
            data,
            []
          ),
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][ADS][CAMPAIGN_CREATE_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_CAMPAIGN_CREATE_FATAL",
      });
    }
  }
);



// ------------------------------------------------------------
// SUBMIT CAMPAIGN TO MODERATION
// ------------------------------------------------------------

app.post(
  "/api/ads/campaigns/:campaignId/submit",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const user =
        await requireAdsAuthUser(req);

      const ownerId =
        String(user.id);

      const campaignId =
        String(
          req.params?.campaignId ||
          ""
        ).trim();

      if (!campaignId) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_ID_REQUIRED",
        });
      }

      const {
        data: campaign,
        error: campaignLoadError,
      } = await supabase
        .from("ads_campaigns")
        .select("*")
        .eq("id", campaignId)
        .eq("owner_id", ownerId)
        .maybeSingle();

      if (campaignLoadError) {
        console.error(
          "[AUTODEAR][ADS][SUBMIT_CAMPAIGN_LOAD_ERROR]",
          {
            ownerId,
            campaignId,
            code:
              campaignLoadError.code,
            message:
              campaignLoadError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_LOAD_ERROR",
        });
      }

      if (!campaign) {
        return res.status(404).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_NOT_FOUND",
        });
      }

      const allowedSourceStatuses =
        new Set([
          "draft",
          "rejected",
          "moderation",
        ]);

      if (
        !allowedSourceStatuses.has(
          String(
            campaign.status ||
            ""
          )
        )
      ) {
        return res.status(409).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_NOT_EDITABLE",
        });
      }

      const title =
        String(
          req.body?.title || ""
        ).trim();

      const description =
        String(
          req.body?.description ||
          ""
        ).trim();

      const ctaText =
        String(
          req.body?.ctaText ||
          "Подробнее"
        ).trim();

      const destinationUrl =
        String(
          req.body?.destinationUrl ||
          ""
        ).trim();

      const imageUri =
        String(
          req.body?.imageUri || ""
        ).trim() || null;

      const advertisedObjectType =
        String(
          req.body
            ?.advertisedObjectType ||
          ""
        ).trim();

      const advertisedObjectName =
        String(
          req.body
            ?.advertisedObjectName ||
          ""
        ).trim();

      const selectedPlacements =
        normalizeAdsStringArray(
          req.body?.placements
        );

      const allowedPlacementKeys =
        new Set([
          "feed",
          "search",
          "listings",
        ]);

      const placementKeys =
        selectedPlacements.filter(
          (item) =>
            allowedPlacementKeys.has(
              item
            )
        );

      const cityIds =
        normalizeAdsStringArray(
          req.body?.cityIds
        );

      const dailyBudgetKopecks =
        normalizeAdsInteger(
          req.body
            ?.dailyBudgetKopecks
        );

      const totalBudgetKopecks =
        normalizeAdsInteger(
          req.body
            ?.totalBudgetKopecks
        );

      const durationDays =
        Math.max(
          1,
          Math.min(
            365,
            normalizeAdsInteger(
              req.body?.durationDays
            )
          )
        );

      if (!title) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_TITLE_REQUIRED",
        });
      }

      if (!destinationUrl) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_DESTINATION_URL_REQUIRED",
        });
      }

      let parsedUrl = null;

      try {
        parsedUrl =
          new URL(
            destinationUrl
          );
      } catch {
        parsedUrl = null;
      }

      if (
        !parsedUrl ||
        ![
          "http:",
          "https:",
        ].includes(
          parsedUrl.protocol
        )
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_DESTINATION_URL_INVALID",
        });
      }

      if (
        placementKeys.length === 0
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_PLACEMENTS_REQUIRED",
        });
      }

      if (cityIds.length === 0) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CITIES_REQUIRED",
        });
      }

      if (
        dailyBudgetKopecks <
        10000
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_DAILY_BUDGET_TOO_LOW",
        });
      }

      if (
        totalBudgetKopecks <
        dailyBudgetKopecks
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_TOTAL_BUDGET_INVALID",
        });
      }

      const startsAt =
        new Date();

      const endsAt =
        new Date(
          startsAt.getTime() +
          durationDays *
            24 *
            60 *
            60 *
            1000
        );

      const weights = {
        feed: 55,
        search: 25,
        listings: 20,
      };

      const totalWeight =
        placementKeys.reduce(
          (sum, key) =>
            sum +
            Number(
              weights[key] || 0
            ),
          0
        ) || 1;

      const placementLabels = {
        feed: "Главная",
        search: "Поиск",
        listings: "Объявления",
      };

      /*
       * Формат креатива должен соответствовать
       * реальному UI-слоту мобильного приложения.
       *
       * feed      -> главный Hero AUTODEAR
       * search    -> большая карточка в поиске
       * listings  -> нативная карточка объявлений
       */
      const placementFormats = {
        feed: "hero_image",
        search: "large_card",
        listings: "feed_native",
      };

      const creative = {
        advertisedObjectType,
        advertisedObjectName,
        title,
        description,
        ctaText,
        destinationUrl,
      };

      /*
       * Сначала удаляем старый набор размещений.
       * Кампания всё это время остаётся draft /
       * rejected / moderation и НЕ становится
       * moderation из-за этой операции.
       */
      const {
        error: deletePlacementsError,
      } = await supabase
        .from("ads_placements")
        .delete()
        .eq(
          "campaign_id",
          campaignId
        )
        .eq(
          "owner_id",
          ownerId
        );

      if (deletePlacementsError) {
        console.error(
          "[AUTODEAR][ADS][SUBMIT_PLACEMENTS_DELETE_ERROR]",
          {
            ownerId,
            campaignId,
            code:
              deletePlacementsError.code,
            message:
              deletePlacementsError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_PLACEMENTS_DELETE_ERROR",
        });
      }

      const placementRows =
        placementKeys.map(
          (placementKey) => {
            const share =
              Number(
                weights[
                  placementKey
                ] || 0
              ) / totalWeight;

            return {
              id:
                `ads_placement_${campaignId}_${placementKey}`,

              campaign_id:
                campaignId,

              owner_id:
                ownerId,

              /*
               * placementKey описывает поверхность,
               * format — реальный рекламный формат,
               * который понимает мобильный Ads Engine.
               */
              format:
                placementFormats[
                  placementKey
                ] ||
                "feed_native",

              title:
                `${title} · ${
                  placementLabels[
                    placementKey
                  ] ||
                  placementKey
                }`,

              status:
                "draft",

              billing_model:
                "cpc",

              price_per_click_kopecks:
                0,

              price_per_thousand_impressions_kopecks:
                0,

              price_per_view_kopecks:
                null,

              billable_video_event:
                null,

              budget_limit_kopecks:
                Math.round(
                  totalBudgetKopecks *
                    share
                ),

              daily_limit_kopecks:
                Math.round(
                  dailyBudgetKopecks *
                    share
                ),

              destination_url:
                destinationUrl,

              cta_text:
                ctaText,

              image_uri:
                imageUri,

              video_uri:
                null,

              creative,

              settings: {
                placementKey,

                placementLabel:
                  placementLabels[
                    placementKey
                  ] ||
                  placementKey,

                adFormat:
                  placementFormats[
                    placementKey
                  ] ||
                  "feed_native",

                masterAspectRatio:
                  "16:9",

                weight:
                  weights[
                    placementKey
                  ] || 0,
              },
            };
          }
        );

      const {
        error: insertPlacementsError,
      } = await supabase
        .from("ads_placements")
        .insert(
          placementRows
        );

      if (insertPlacementsError) {
        console.error(
          "[AUTODEAR][ADS][SUBMIT_PLACEMENTS_INSERT_ERROR]",
          {
            ownerId,
            campaignId,
            code:
              insertPlacementsError.code,
            message:
              insertPlacementsError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_PLACEMENTS_INSERT_ERROR",
        });
      }

      /*
       * Подготовленные placements переводим
       * на модерацию до самой кампании.
       * Если следующий UPDATE кампании упадёт,
       * кампания не будет ложно отмечена
       * как отправленная.
       */
      const {
        error:
          placementModerationError,
      } = await supabase
        .from("ads_placements")
        .update({
          status:
            "moderation",
        })
        .eq(
          "campaign_id",
          campaignId
        )
        .eq(
          "owner_id",
          ownerId
        );

      if (placementModerationError) {
        console.error(
          "[AUTODEAR][ADS][SUBMIT_PLACEMENT_STATUS_ERROR]",
          {
            ownerId,
            campaignId,
            code:
              placementModerationError.code,
            message:
              placementModerationError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_PLACEMENT_STATUS_ERROR",
        });
      }

      /*
       * КАМПАНИЯ ПЕРЕХОДИТ В MODERATION
       * ТОЛЬКО ПОСЛЕДНИМ ШАГОМ.
       */
      const {
        data: updatedCampaign,
        error: updateCampaignError,
      } = await supabase
        .from("ads_campaigns")
        .update({
          total_budget_kopecks:
            totalBudgetKopecks,

          daily_budget_kopecks:
            dailyBudgetKopecks,

          starts_at:
            startsAt.toISOString(),

          ends_at:
            endsAt.toISOString(),

          city_ids:
            cityIds,

          status:
            "moderation",
        })
        .eq(
          "id",
          campaignId
        )
        .eq(
          "owner_id",
          ownerId
        )
        .select("*")
        .maybeSingle();

      if (updateCampaignError) {
        console.error(
          "[AUTODEAR][ADS][SUBMIT_CAMPAIGN_UPDATE_ERROR]",
          {
            ownerId,
            campaignId,
            code:
              updateCampaignError.code,
            message:
              updateCampaignError.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_SUBMIT_UPDATE_ERROR",
        });
      }

      if (!updatedCampaign) {
        return res.status(404).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_NOT_FOUND",
        });
      }

      const placements =
        await loadAdsCampaignPlacements(
          ownerId,
          [campaignId]
        );

      console.log(
        "[AUTODEAR][ADS][CAMPAIGN_SUBMITTED]",
        {
          ownerId,
          campaignId,
          placements:
            placementKeys,
          cityIds,
          dailyBudgetKopecks,
          totalBudgetKopecks,
        }
      );

      return res.json({
        ok: true,
        campaign:
          mapAdsCampaignRow(
            updatedCampaign,
            placements.get(
              campaignId
            ) || []
          ),
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][ADS][CAMPAIGN_SUBMIT_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_CAMPAIGN_SUBMIT_FATAL",
      });
    }
  }
);


// ------------------------------------------------------------
// UPDATE CAMPAIGN
// ------------------------------------------------------------

app.put(
  "/api/ads/campaigns/:campaignId",
  async (req, res) => {
    try {
      if (!supabase) {
        return res.status(500).json({
          ok: false,
          error:
            "SUPABASE_NOT_CONFIGURED",
        });
      }

      const user =
        await requireAdsAuthUser(req);

      const ownerId =
        String(user.id);

      const campaignId =
        String(
          req.params?.campaignId ||
          ""
        ).trim();

      if (!campaignId) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_ID_REQUIRED",
        });
      }

      const patch = {};

      if (
        req.body?.name !==
        undefined
      ) {
        patch.name =
          String(
            req.body.name || ""
          ).trim();
      }

      if (
        req.body?.clientName !==
        undefined
      ) {
        patch.client_name =
          String(
            req.body.clientName ||
            ""
          ).trim();
      }

      if (
        req.body?.status !==
        undefined
      ) {
        const allowedStatuses =
          new Set([
            "draft",
            "moderation",
            "active",
            "paused",
            "completed",
            "rejected",
            "archived",
          ]);

        const status =
          String(
            req.body.status || ""
          );

        if (
          !allowedStatuses.has(
            status
          )
        ) {
          return res
            .status(400)
            .json({
              ok: false,
              error:
                "ADS_CAMPAIGN_STATUS_INVALID",
            });
        }

        patch.status =
          status;
      }

      if (
        req.body
          ?.totalBudgetKopecks !==
        undefined
      ) {
        patch.total_budget_kopecks =
          normalizeAdsInteger(
            req.body
              .totalBudgetKopecks
          );
      }

      if (
        req.body
          ?.dailyBudgetKopecks !==
        undefined
      ) {
        patch.daily_budget_kopecks =
          normalizeAdsInteger(
            req.body
              .dailyBudgetKopecks
          );
      }

      if (
        req.body?.startsAt !==
        undefined
      ) {
        patch.starts_at =
          req.body.startsAt ||
          null;
      }

      if (
        req.body?.endsAt !==
        undefined
      ) {
        patch.ends_at =
          req.body.endsAt ||
          null;
      }

      if (
        req.body?.cityIds !==
        undefined
      ) {
        patch.city_ids =
          normalizeAdsStringArray(
            req.body.cityIds
          );
      }

      if (
        Object.keys(patch)
          .length === 0
      ) {
        return res.status(400).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_PATCH_EMPTY",
        });
      }

      const {
        data,
        error,
      } = await supabase
        .from("ads_campaigns")
        .update(patch)
        .eq(
          "id",
          campaignId
        )
        .eq(
          "owner_id",
          ownerId
        )
        .select("*")
        .maybeSingle();

      if (error) {
        console.error(
          "[AUTODEAR][ADS][CAMPAIGN_UPDATE_ERROR]",
          {
            ownerId,
            campaignId,
            code: error.code,
            message:
              error.message,
          }
        );

        return res.status(500).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_UPDATE_ERROR",
        });
      }

      if (!data) {
        return res.status(404).json({
          ok: false,
          error:
            "ADS_CAMPAIGN_NOT_FOUND",
        });
      }

      const placements =
        await loadAdsCampaignPlacements(
          ownerId,
          [campaignId]
        );

      return res.json({
        ok: true,
        campaign:
          mapAdsCampaignRow(
            data,
            placements.get(
              campaignId
            ) || []
          ),
      });
    } catch (error) {
      const status =
        Number(
          error?.statusCode || 500
        );

      console.error(
        "[AUTODEAR][ADS][CAMPAIGN_UPDATE_FATAL]",
        error
      );

      return res.status(status).json({
        ok: false,
        error:
          error?.message ||
          "ADS_CAMPAIGN_UPDATE_FATAL",
      });
    }
  }
);



/*
 * AUTODEAR business tomorrow reminder.
 *
 * Один вечерний push владельцу станции:
 * - источник записей: business_bookings;
 * - неподтверждённые business_requests не входят;
 * - время отправки: через 1 час после закрытия;
 * - если сегодня выходной / 24x7 / график неизвестен:
 *   используем 19:00;
 * - дата и время считаются в timezone станции;
 * - если timezone не заполнен, временный fallback:
 *   Europe/Moscow;
 * - notifications используется как постоянный журнал,
 *   чтобы после рестарта сервера не отправить push повторно.
 */

const AUTODEAR_BUSINESS_REMINDER_TYPE =
  "business_tomorrow_schedule";

const AUTODEAR_BUSINESS_REMINDER_FALLBACK_TIMEZONE =
  "Europe/Moscow";

const AUTODEAR_BUSINESS_REMINDER_FALLBACK_MINUTE =
  19 * 60;

let autodearBusinessReminderSweepRunning =
  false;

function autodearSafeTimezone(value) {
  const requested =
    String(value || "").trim();

  if (!requested) {
    return AUTODEAR_BUSINESS_REMINDER_FALLBACK_TIMEZONE;
  }

  try {
    new Intl.DateTimeFormat(
      "en-US",
      {
        timeZone:
          requested,
      }
    ).format(
      new Date()
    );

    return requested;
  } catch {
    console.warn(
      "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][INVALID_TIMEZONE]",
      {
        timezone:
          requested,
        fallback:
          AUTODEAR_BUSINESS_REMINDER_FALLBACK_TIMEZONE,
      }
    );

    return AUTODEAR_BUSINESS_REMINDER_FALLBACK_TIMEZONE;
  }
}

function autodearZonedParts(
  value,
  timezone
) {
  const date =
    value instanceof Date
      ? value
      : new Date(value);

  const safeTimezone =
    autodearSafeTimezone(
      timezone
    );

  const formatter =
    new Intl.DateTimeFormat(
      "en-CA",
      {
        timeZone:
          safeTimezone,
        year:
          "numeric",
        month:
          "2-digit",
        day:
          "2-digit",
        hour:
          "2-digit",
        minute:
          "2-digit",
        hourCycle:
          "h23",
      }
    );

  const parts =
    Object.fromEntries(
      formatter
        .formatToParts(date)
        .filter(
          (part) =>
            part.type !==
            "literal"
        )
        .map(
          (part) => [
            part.type,
            part.value,
          ]
        )
    );

  return {
    timezone:
      safeTimezone,

    date:
      `${parts.year}-${parts.month}-${parts.day}`,

    hour:
      Number(
        parts.hour
      ),

    minute:
      Number(
        parts.minute
      ),
  };
}

function autodearAddDaysToDateKey(
  dateKey,
  amount
) {
  const match =
    String(
      dateKey || ""
    ).match(
      /^(\d{4})-(\d{2})-(\d{2})$/
    );

  if (!match) {
    return "";
  }

  const value =
    new Date(
      Date.UTC(
        Number(
          match[1]
        ),
        Number(
          match[2]
        ) - 1,
        Number(
          match[3]
        )
      )
    );

  value.setUTCDate(
    value.getUTCDate() +
      Number(
        amount || 0
      )
  );

  const year =
    value.getUTCFullYear();

  const month =
    String(
      value.getUTCMonth() + 1
    ).padStart(
      2,
      "0"
    );

  const day =
    String(
      value.getUTCDate()
    ).padStart(
      2,
      "0"
    );

  return `${year}-${month}-${day}`;
}

function autodearWeekdayIdFromDateKey(
  dateKey
) {
  const match =
    String(
      dateKey || ""
    ).match(
      /^(\d{4})-(\d{2})-(\d{2})$/
    );

  if (!match) {
    return "";
  }

  const value =
    new Date(
      Date.UTC(
        Number(
          match[1]
        ),
        Number(
          match[2]
        ) - 1,
        Number(
          match[3]
        ),
        12
      )
    );

  return [
    "sun",
    "mon",
    "tue",
    "wed",
    "thu",
    "fri",
    "sat",
  ][
    value.getUTCDay()
  ];
}

function autodearParseClockMinutes(
  value
) {
  const match =
    String(
      value || ""
    )
      .trim()
      .match(
        /^(\d{1,2}):(\d{2})/
      );

  if (!match) {
    return null;
  }

  const hour =
    Number(
      match[1]
    );

  const minute =
    Number(
      match[2]
    );

  if (
    !Number.isInteger(
      hour
    ) ||
    !Number.isInteger(
      minute
    ) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }

  return (
    hour * 60 +
    minute
  );
}

function autodearBusinessReminderMinute(
  station,
  todayKey
) {
  if (
    station?.works_24_7 ===
    true
  ) {
    return AUTODEAR_BUSINESS_REMINDER_FALLBACK_MINUTE;
  }

  const schedule =
    Array.isArray(
      station?.work_schedule
    )
      ? station.work_schedule
      : [];

  const weekdayId =
    autodearWeekdayIdFromDateKey(
      todayKey
    );

  const todaySchedule =
    schedule.find(
      (item) =>
        String(
          item?.id || ""
        )
          .trim()
          .toLowerCase() ===
        weekdayId
    );

  if (
    !todaySchedule ||
    todaySchedule.enabled ===
      false
  ) {
    return AUTODEAR_BUSINESS_REMINDER_FALLBACK_MINUTE;
  }

  const closeMinutes =
    autodearParseClockMinutes(
      todaySchedule.close
    );

  if (
    closeMinutes ==
    null
  ) {
    return AUTODEAR_BUSINESS_REMINDER_FALLBACK_MINUTE;
  }

  const reminderMinutes =
    closeMinutes + 60;

  if (
    reminderMinutes >=
    24 * 60
  ) {
    return 23 * 60 + 59;
  }

  return reminderMinutes;
}

function autodearBookingTime(value) {
  const raw =
    String(
      value || ""
    ).trim();

  if (!raw) {
    return "";
  }

  const match =
    raw.match(
      /(\d{1,2}):(\d{2})/
    );

  if (!match) {
    return raw;
  }

  return `${String(
    match[1]
  ).padStart(
    2,
    "0"
  )}:${match[2]}`;
}

/*
 * PUSH_RECIPIENT_ROLE_V2
 *
 * Push data содержит recipient_role.
 * Клиент AUTODEAR использует это поле,
 * чтобы до навигации открыть правильный
 * рабочий контур пользователя.
 */
async function sendAutodearExpoPush({
  tokens,
  title,
  body,
  data,
}) {
  const cleanTokens =
    Array.from(
      new Set(
        (
          Array.isArray(
            tokens
          )
            ? tokens
            : []
        )
          .map(
            (item) =>
              String(
                item || ""
              ).trim()
          )
          .filter(
            Boolean
          )
      )
    );

  if (
    !cleanTokens.length
  ) {
    return {
      ok:
        true,
      sent:
        0,
      reason:
        "NO_PUSH_TOKENS",
    };
  }

  const messages =
    cleanTokens.map(
      (to) => ({
        to,
        sound:
          "default",
        title,
        body,
        data:
          data || {},
      })
    );

  const response =
    await fetch(
      "https://exp.host/--/api/v2/push/send",
      {
        method:
          "POST",

        headers: {
          Accept:
            "application/json",

          "Content-Type":
            "application/json",
        },

        body:
          JSON.stringify(
            messages
          ),
      }
    );

  const responseText =
    await response.text();

  if (
    !response.ok
  ) {
    throw new Error(
      `EXPO_PUSH_FAILED_${response.status}: ${responseText}`
    );
  }

  let payload =
    null;

  try {
    payload =
      JSON.parse(
        responseText
      );
  } catch {
    payload = {
      raw:
        responseText,
    };
  }

  return {
    ok:
      true,
    sent:
      cleanTokens.length,
    payload,
  };
}

async function buildBusinessTomorrowReminder(
  stationId
) {
  if (!supabase) {
    throw new Error(
      "SUPABASE_NOT_CONFIGURED"
    );
  }

  const targetStationId =
    String(
      stationId || ""
    ).trim();

  if (!targetStationId) {
    throw new Error(
      "STATION_ID_REQUIRED"
    );
  }

  const {
    data:
      station,
    error:
      stationError,
  } =
    await supabase
      .from(
        "stations"
      )
      .select(
        [
          "id",
          "owner_id",
          "name",
          "legal_name",
          "timezone",
          "work_schedule",
          "works_24_7",
        ].join(",")
      )
      .eq(
        "id",
        targetStationId
      )
      .maybeSingle();

  if (
    stationError
  ) {
    throw stationError;
  }

  if (!station) {
    throw new Error(
      "STATION_NOT_FOUND"
    );
  }

  const timezone =
    autodearSafeTimezone(
      station.timezone
    );

  const localNow =
    autodearZonedParts(
      new Date(),
      timezone
    );

  const tomorrow =
    autodearAddDaysToDateKey(
      localNow.date,
      1
    );

  const {
    data:
      bookingRows,
    error:
      bookingsError,
  } =
    await supabase
      .from(
        "business_bookings"
      )
      .select("*")
      .eq(
        "business_id",
        targetStationId
      )
      .eq(
        "booking_date",
        tomorrow
      );

  if (
    bookingsError
  ) {
    throw bookingsError;
  }

  const bookings =
    (
      Array.isArray(
        bookingRows
      )
        ? bookingRows
        : []
    )
      .filter(
        (item) => {
          const status =
            String(
              item?.status ||
                ""
            )
              .trim()
              .toLowerCase();

          return (
            status !==
              "cancelled" &&
            status !==
              "rejected"
          );
        }
      )
      .sort(
        (a, b) =>
          autodearBookingTime(
            a?.start_time
          ).localeCompare(
            autodearBookingTime(
              b?.start_time
            )
          )
      );

  const baseResult = {
    ok:
      true,

    stationId:
      targetStationId,

    ownerId:
      String(
        station.owner_id ||
          ""
      ).trim(),

    stationName:
      station.name ||
      station.legal_name ||
      "Бизнес AUTODEAR",

    timezone,

    localDate:
      localNow.date,

    localTime:
      `${String(
        localNow.hour
      ).padStart(
        2,
        "0"
      )}:${String(
        localNow.minute
      ).padStart(
        2,
        "0"
      )}`,

    workSchedule:
      station.work_schedule ||
      null,

    works24x7:
      station.works_24_7 ===
      true,

    tomorrow,
  };

  if (
    !bookings.length
  ) {
    return {
      ...baseResult,

      hasBookings:
        false,

      count:
        0,

      bookings:
        [],
    };
  }

  const first =
    bookings[0];

  const firstTime =
    autodearBookingTime(
      first?.start_time
    );

  const customerName =
    String(
      first?.customer_name ||
        ""
    ).trim();

  const car =
    String(
      first?.car || ""
    ).trim();

  const service =
    String(
      first?.service || ""
    ).trim();

  let title =
    "";

  let body =
    "";

  const sourceLabel =
    String(
      first?.source || ""
    )
      .trim()
      .toLowerCase() ===
    "manual"
      ? "своя запись"
      : "запись клиента";

  if (
    bookings.length ===
    1
  ) {
    const personAndCar =
      [
        customerName,
        car,
      ]
        .filter(
          Boolean
        )
        .join(
          ", "
        );

    title =
      firstTime
        ? `Завтра в ${firstTime}${
            personAndCar
              ? ` — ${personAndCar}`
              : ""
          }`
        : `Завтра запись${
            personAndCar
              ? ` — ${personAndCar}`
              : ""
          }`;

    const details =
      [
        service,
        sourceLabel,
      ].filter(
        Boolean
      );

    body =
      details.length
        ? details.join(
            " · "
          )
        : "Откройте расписание, чтобы посмотреть детали.";
  } else {
    const count =
      bookings.length;

    const mod10 =
      count % 10;

    const mod100 =
      count % 100;

    const bookingWord =
      mod10 === 1 &&
      mod100 !== 11
        ? "запись"
        : mod10 >= 2 &&
          mod10 <= 4 &&
          !(
            mod100 >= 12 &&
            mod100 <= 14
          )
        ? "записи"
        : "записей";

    title =
      `Завтра ${count} ${bookingWord}`;

    const personAndCar =
      [
        customerName,
        car,
      ]
        .filter(
          Boolean
        )
        .join(
          ", "
        );

    body =
      firstTime
        ? `Первая в ${firstTime}${
            personAndCar
              ? ` — ${personAndCar}`
              : ""
          }`
        : `Первая запись${
            personAndCar
              ? ` — ${personAndCar}`
              : ""
          }`;
  }

  return {
    ...baseResult,

    hasBookings:
      true,

    count:
      bookings.length,

    title,
    body,

    firstBookingId:
      first?.id ||
      null,

    bookings,
  };
}

async function autodearBusinessReminderAlreadySent({
  stationId,
  timezone,
  localDate,
}) {
  const {
    data:
      rows,
    error,
  } =
    await supabase
      .from(
        "notifications"
      )
      .select(
        "id,created_at"
      )
      .eq(
        "recipient_role",
        "business"
      )
      .eq(
        "recipient_id",
        stationId
      )
      .eq(
        "type",
        AUTODEAR_BUSINESS_REMINDER_TYPE
      )
      .order(
        "created_at",
        {
          ascending:
            false,
        }
      )
      .limit(
        10
      );

  if (error) {
    throw error;
  }

  return (
    Array.isArray(
      rows
    )
      ? rows
      : []
  ).some(
    (row) => {
      if (
        !row?.created_at
      ) {
        return false;
      }

      return (
        autodearZonedParts(
          row.created_at,
          timezone
        ).date ===
        localDate
      );
    }
  );
}

async function autodearProcessBusinessTomorrowReminder(
  stationId
) {
  const reminder =
    await buildBusinessTomorrowReminder(
      stationId
    );

  if (
    !reminder.hasBookings
  ) {
    return {
      ok:
        true,
      skipped:
        true,
      reason:
        "NO_TOMORROW_BOOKINGS",
      stationId:
        reminder.stationId,
    };
  }

  if (
    !reminder.ownerId
  ) {
    return {
      ok:
        true,
      skipped:
        true,
      reason:
        "NO_OWNER",
      stationId:
        reminder.stationId,
    };
  }

  const now =
    autodearZonedParts(
      new Date(),
      reminder.timezone
    );

  const currentMinute =
    now.hour * 60 +
    now.minute;

  const {
    data:
      stationRow,
    error:
      stationError,
  } =
    await supabase
      .from(
        "stations"
      )
      .select(
        "id,work_schedule,works_24_7"
      )
      .eq(
        "id",
        reminder.stationId
      )
      .maybeSingle();

  if (
    stationError
  ) {
    throw stationError;
  }

  const dueMinute =
    autodearBusinessReminderMinute(
      stationRow || {},
      now.date
    );

  if (
    currentMinute <
    dueMinute
  ) {
    return {
      ok:
        true,
      skipped:
        true,
      reason:
        "NOT_DUE_YET",
      stationId:
        reminder.stationId,
      localTime:
        reminder.localTime,
      dueMinute,
    };
  }

  const alreadySent =
    await autodearBusinessReminderAlreadySent({
      stationId:
        reminder.stationId,

      timezone:
        reminder.timezone,

      localDate:
        now.date,
    });

  if (
    alreadySent
  ) {
    return {
      ok:
        true,
      skipped:
        true,
      reason:
        "ALREADY_SENT",
      stationId:
        reminder.stationId,
    };
  }

  const {
    data:
      tokenRows,
    error:
      tokensError,
  } =
    await supabase
      .from(
        "device_push_tokens"
      )
      .select(
        "expo_push_token"
      )
      .eq(
        "user_id",
        reminder.ownerId
      )
      .eq(
        "is_active",
        true
      );

  if (
    tokensError
  ) {
    throw tokensError;
  }

  const tokens =
    (
      Array.isArray(
        tokenRows
      )
        ? tokenRows
        : []
    )
      .map(
        (row) =>
          String(
            row?.expo_push_token ||
              ""
          ).trim()
      )
      .filter(
        Boolean
      );

  const pushResult =
    await sendAutodearExpoPush({
      tokens,

      title:
        reminder.title,

      body:
        reminder.body,

      data: {
        recipient_role:
          "business",

        type:
          AUTODEAR_BUSINESS_REMINDER_TYPE,

        stationId:
          reminder.stationId,

        businessId:
          reminder.stationId,

        date:
          reminder.tomorrow,

        bookingId:
          reminder.firstBookingId ||
          null,
      },
    });

  if (
    !pushResult.sent
  ) {
    console.log(
      "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][NO_PUSH_TOKENS]",
      {
        stationId:
          reminder.stationId,

        ownerId:
          reminder.ownerId,
      }
    );

    return {
      ok:
        true,

      skipped:
        true,

      reason:
        "NO_PUSH_TOKENS",

      stationId:
        reminder.stationId,
    };
  }

  const {
    error:
      notificationError,
  } =
    await supabase
      .from(
        "notifications"
      )
      .insert({
        recipient_role:
          "business",

        recipient_id:
          reminder.stationId,

        title:
          reminder.title,

        body:
          reminder.body,

        type:
          AUTODEAR_BUSINESS_REMINDER_TYPE,

        is_read:
          false,

        created_at:
          new Date().toISOString(),
      });

  if (
    notificationError
  ) {
    throw notificationError;
  }

  console.log(
    "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][SENT]",
    {
      stationId:
        reminder.stationId,

      ownerId:
        reminder.ownerId,

      timezone:
        reminder.timezone,

      localDate:
        now.date,

      tomorrow:
        reminder.tomorrow,

      count:
        reminder.count,

      pushSent:
        pushResult.sent,
    }
  );

  return {
    ok:
      true,

    sent:
      true,

    stationId:
      reminder.stationId,

    push:
      pushResult,
  };
}

async function runAutodearBusinessTomorrowReminderSweep() {
  if (
    autodearBusinessReminderSweepRunning ||
    !supabase
  ) {
    return;
  }

  autodearBusinessReminderSweepRunning =
    true;

  try {
    const {
      data:
        stations,
      error:
        stationsError,
    } =
      await supabase
        .from(
          "stations"
        )
        .select(
          "id"
        );

    if (
      stationsError
    ) {
      throw stationsError;
    }

    for (
      const station of
      Array.isArray(
        stations
      )
        ? stations
        : []
    ) {
      const stationId =
        String(
          station?.id || ""
        ).trim();

      if (
        !stationId
      ) {
        continue;
      }

      try {
        await autodearProcessBusinessTomorrowReminder(
          stationId
        );
      } catch (error) {
        console.error(
          "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][STATION_ERROR]",
          {
            stationId,
            message:
              error?.message ||
              String(
                error
              ),
          }
        );
      }
    }
  } catch (error) {
    console.error(
      "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][SWEEP_ERROR]",
      error
    );
  } finally {
    autodearBusinessReminderSweepRunning =
      false;
  }
}


/*
 * AUTODEAR customer booking reminders.
 *
 * Источник истины:
 * business_bookings со status=confirmed.
 *
 * Напоминания:
 * - за 24 часа;
 * - за 1 час;
 * - за 15 минут.
 *
 * Дедупликация постоянная через notifications:
 * один booking + один eventType отправляются только один раз.
 */
const CUSTOMER_BOOKING_REMINDER_INTERVAL_MS =
  60 * 1000;

const CUSTOMER_BOOKING_REMINDER_WINDOWS = [
  {
    eventType: "booking_reminder_24h",
    minutesBefore: 24 * 60,
    toleranceMinutes: 2,
  },
  {
    eventType: "booking_reminder_1h",
    minutesBefore: 60,
    toleranceMinutes: 2,
  },
  {
    eventType: "booking_reminder_15m",
    minutesBefore: 15,
    toleranceMinutes: 2,
  },
];

let customerBookingReminderRunning = false;

function autodearBookingDateTimeUtc(
  dateKey,
  timeValue,
  timezone
) {
  const date = String(dateKey || "").trim();

  const time = autodearBookingTime(
    timeValue
  );

  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !/^\d{2}:\d{2}$/.test(time)
  ) {
    return null;
  }

  const [year, month, day] =
    date.split("-").map(Number);

  const [hour, minute] =
    time.split(":").map(Number);

  /*
   * Находим UTC instant, который соответствует
   * локальным дате/времени станции.
   *
   * Используем уже существующий
   * autodearZonedParts(), поэтому не вводим
   * стороннюю timezone-библиотеку.
   */
  let guess = new Date(
    Date.UTC(
      year,
      month - 1,
      day,
      hour,
      minute,
      0,
      0
    )
  );

  for (let index = 0; index < 3; index += 1) {
    const parts =
      autodearZonedParts(
        guess,
        timezone
      );

    const currentAsUtc =
      Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour),
        Number(parts.minute),
        0,
        0
      );

    const desiredAsUtc =
      Date.UTC(
        year,
        month - 1,
        day,
        hour,
        minute,
        0,
        0
      );

    const delta =
      desiredAsUtc - currentAsUtc;

    if (Math.abs(delta) < 1000) {
      break;
    }

    guess =
      new Date(
        guess.getTime() + delta
      );
  }

  return guess;
}

function buildCustomerBookingReminderCopy(
  booking,
  station,
  eventType
) {
  const stationName =
    String(
      station?.name ||
        station?.legal_name ||
        "СТО AUTODEAR"
    ).trim();

  const stationAddress =
    String(
      station?.address_full ||
        station?.address ||
        ""
    ).trim();

  const service =
    String(
      booking?.service || ""
    ).trim();

  const time =
    autodearBookingTime(
      booking?.start_time
    );

  if (
    eventType ===
    "booking_reminder_15m"
  ) {
    const details = [
      stationName,
      stationAddress,
    ].filter(Boolean);

    return {
      title:
        "Запись через 15 минут",
      body:
        details.length
          ? `В ${time} — ${details.join(
              " · "
            )}`
          : `В ${time} у вас запись на СТО.`,
    };
  }

  if (
    eventType ===
    "booking_reminder_1h"
  ) {
    const details = [
      stationName,
      stationAddress,
    ].filter(Boolean);

    return {
      title:
        "Скоро запись на сервис",
      body:
        details.length
          ? `Через час, в ${time} — ${details.join(
              " · "
            )}`
          : `Через час, в ${time} у вас запись на СТО.`,
    };
  }

  const details = [
    service,
    stationName,
  ].filter(Boolean);

  return {
    title:
      "Напоминание о записи",
    body:
      details.length
        ? `Завтра в ${time} — ${details.join(
            " · "
          )}`
        : `Завтра в ${time} у вас запись на сервис.`,
  };
}

async function customerBookingReminderAlreadySent(
  bookingId,
  eventType
) {
  const {
    data,
    error,
  } = await supabase
    .from("notifications")
    .select("id")
    .eq(
      "related_type",
      eventType
    )
    .eq(
      "related_id",
      String(bookingId)
    )
    .limit(1);

  if (error) {
    throw error;
  }

  return (
    Array.isArray(data) &&
    data.length > 0
  );
}

async function runCustomerBookingReminders() {
  if (
    customerBookingReminderRunning ||
    !supabase
  ) {
    return;
  }

  customerBookingReminderRunning = true;

  try {
    const now = new Date();

    /*
     * Достаточно ближайших ~24 часов.
     * Берём сегодня/завтра/послезавтра по UTC,
     * затем точное окно рассчитываем уже
     * в timezone станции.
     */
    const dateKeys = [];

    for (
      let offset = 0;
      offset <= 2;
      offset += 1
    ) {
      const date =
        new Date(
          now.getTime() +
            offset *
              24 *
              60 *
              60 *
              1000
        );

      dateKeys.push(
        date
          .toISOString()
          .slice(0, 10)
      );
    }

    const {
      data: bookingRows,
      error: bookingsError,
    } = await supabase
      .from("business_bookings")
      .select("*")
      .in(
        "booking_date",
        dateKeys
      )
      .eq(
        "status",
        "confirmed"
      );

    if (bookingsError) {
      throw bookingsError;
    }

    const bookings =
      Array.isArray(bookingRows)
        ? bookingRows
        : [];

    if (!bookings.length) {
      return;
    }

    const stationIds = [
      ...new Set(
        bookings
          .map(
            (booking) =>
              String(
                booking?.business_id ||
                  ""
              ).trim()
          )
          .filter(Boolean)
      ),
    ];

    if (!stationIds.length) {
      return;
    }

    const {
      data: stationRows,
      error: stationsError,
    } = await supabase
      .from("stations")
      .select(
        "id,name,legal_name,address,address_full,timezone"
      )
      .in(
        "id",
        stationIds
      );

    if (stationsError) {
      throw stationsError;
    }

    const stationsById =
      new Map(
        (
          Array.isArray(stationRows)
            ? stationRows
            : []
        ).map(
          (station) => [
            String(station.id),
            station,
          ]
        )
      );

    for (const booking of bookings) {
      const bookingId =
        String(
          booking?.id || ""
        ).trim();

      const customerId =
        String(
          booking?.customer_id ||
            ""
        ).trim();

      const stationId =
        String(
          booking?.business_id ||
            ""
        ).trim();

      if (
        !bookingId ||
        !customerId ||
        !stationId
      ) {
        continue;
      }

      const station =
        stationsById.get(
          stationId
        );

      if (!station) {
        continue;
      }

      const timezone =
        autodearSafeTimezone(
          station.timezone
        );

      const bookingAt =
        autodearBookingDateTimeUtc(
          booking.booking_date,
          booking.start_time,
          timezone
        );

      if (!bookingAt) {
        continue;
      }

      const minutesUntil =
        (
          bookingAt.getTime() -
          now.getTime()
        ) /
        60000;

      for (
        const rule of
        CUSTOMER_BOOKING_REMINDER_WINDOWS
      ) {
        const distance =
          Math.abs(
            minutesUntil -
              rule.minutesBefore
          );

        if (
          distance >
          rule.toleranceMinutes
        ) {
          continue;
        }

        const alreadySent =
          await customerBookingReminderAlreadySent(
            bookingId,
            rule.eventType
          );

        if (alreadySent) {
          continue;
        }

        const {
          data: tokenRows,
          error: tokensError,
        } = await supabase
          .from(
            "device_push_tokens"
          )
          .select(
            "expo_push_token"
          )
          .eq(
            "user_id",
            customerId
          )
          .eq(
            "is_active",
            true
          );

        if (tokensError) {
          throw tokensError;
        }

        const tokens =
          (
            Array.isArray(tokenRows)
              ? tokenRows
              : []
          )
            .map(
              (row) =>
                String(
                  row?.expo_push_token ||
                    ""
                ).trim()
            )
            .filter(Boolean);

        if (!tokens.length) {
          continue;
        }

        const copy =
          buildCustomerBookingReminderCopy(
            booking,
            station,
            rule.eventType
          );

        const requestId =
          String(
            booking?.request_id ||
              ""
          ).trim();

        /*
         * Клиент уже умеет открыть явный route.
         * Передаём также все ID, чтобы позже
         * маршрут можно было уточнять без
         * изменения scheduler.
         */
        const pushData = {
          recipient_role:
            "user",

          type:
            rule.eventType,
          eventType:
            rule.eventType,
          category:
            "booking",
          bookingId,
          requestId:
            requestId || null,
          stationId,
          route:
            requestId
              ? `/profile/bookings?requestId=${encodeURIComponent(
                  requestId
                )}`
              : "/profile/bookings",
        };

        /*
         * Сначала резервируем notification как
         * постоянный ключ дедупликации.
         *
         * Если push не отправился — удаляем резерв,
         * чтобы следующий sweep мог повторить попытку.
         */
        const {
          data:
            reservedNotification,
          error:
            notificationError,
        } = await supabase
          .from("notifications")
          .insert({
            recipient_role:
              "user",
            recipient_id:
              customerId,
            title:
              copy.title,
            body:
              copy.body,
            type:
              "booking",
            related_type:
              rule.eventType,
            related_id:
              bookingId,
            is_read:
              false,
          })
          .select("id")
          .single();

        if (notificationError) {
          throw notificationError;
        }

        try {
          const pushResult =
            await sendAutodearExpoPush({
              tokens,
              title:
                copy.title,
              body:
                copy.body,
              data:
                pushData,
            });

          if (
            !pushResult ||
            !pushResult.sent
          ) {
            throw new Error(
              "CUSTOMER_BOOKING_REMINDER_PUSH_NOT_SENT"
            );
          }
        } catch (pushError) {
          const reservedId =
            String(
              reservedNotification?.id ||
                ""
            ).trim();

          if (reservedId) {
            const {
              error:
                rollbackError,
            } = await supabase
              .from("notifications")
              .delete()
              .eq(
                "id",
                reservedId
              );

            if (rollbackError) {
              console.error(
                "[AUTODEAR][CUSTOMER_BOOKING_REMINDER][ROLLBACK_ERROR]",
                {
                  bookingId,
                  eventType:
                    rule.eventType,
                  notificationId:
                    reservedId,
                  message:
                    rollbackError.message ||
                    String(
                      rollbackError
                    ),
                }
              );
            }
          }

          throw pushError;
        }

        console.log(
          "[AUTODEAR][CUSTOMER_BOOKING_REMINDER][SENT]",
          {
            eventType:
              rule.eventType,
            bookingId,
            customerId,
            stationId,
          }
        );
      }
    }
  } catch (error) {
    console.error(
      "[AUTODEAR][CUSTOMER_BOOKING_REMINDER][ERROR]",
      {
        message:
          error?.message ||
          String(error),
      }
    );
  } finally {
    customerBookingReminderRunning = false;
  }
}

function startCustomerBookingReminderScheduler() {
  setTimeout(
    () => {
      runCustomerBookingReminders();
    },
    5000
  );

  setInterval(
    () => {
      runCustomerBookingReminders();
    },
    CUSTOMER_BOOKING_REMINDER_INTERVAL_MS
  );
}

function startBusinessTomorrowReminderScheduler() {
  const run =
    () => {
      runAutodearBusinessTomorrowReminderSweep()
        .catch(
          (error) => {
            console.error(
              "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][UNHANDLED]",
              error
            );
          }
        );
    };

  setTimeout(
    run,
    5000
  );

  const timer =
    setInterval(
      run,
      60 * 1000
    );

  if (
    typeof timer.unref ===
    "function"
  ) {
    timer.unref();
  }

  console.log(
    "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][SCHEDULER_STARTED]"
  );
}

/*
 * Диагностический endpoint.
 * Ничего не отправляет.
 */
app.get(
  "/api/developer/business-tomorrow-reminder-preview",
  async (req, res) => {
    try {
      const stationId =
        String(
          req.query?.stationId ||
            ""
        ).trim();

      const result =
        await buildBusinessTomorrowReminder(
          stationId
        );

      return res.json({
        ok:
          true,

        reminder:
          result,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][BUSINESS_TOMORROW_REMINDER][PREVIEW_ERROR]",
        error
      );

      return res
        .status(
          500
        )
        .json({
          ok:
            false,

          error:
            error?.message ||
            "BUSINESS_TOMORROW_REMINDER_PREVIEW_FAILED",
        });
    }
  }
);


// AUTODEAR V387.25I: Retire duplicate privileged token registration.
// Device registration is performed directly under the authenticated user's RLS.
app.post("/api/push/register-token", (req, res) => {
  return res.status(410).json({
    ok: false,
    error: "PUSH_REGISTRATION_MOVED_TO_SUPABASE",
  });
});

app.post("/api/developer/diagnose", async (req, res) => {
  try {
    const snapshot = req.body?.snapshot || {};

    const result = await diagnoseDeveloperSnapshot(snapshot);

    return res.json({
      ok: true,
      aiUsed: result.aiUsed,
      diagnosis: result.diagnosis,
    });
  } catch (error) {
    console.error("[AUTODEAR][DEVELOPER_DIAGNOSE_ROUTE]", error);

    return res.status(500).json({
      ok: false,
      error: error?.message || "DEVELOPER_DIAGNOSE_FAILED",
    });
  }
});

app.post("/api/assistant/cache/clear", (req, res) => {
  cacheStore.clear();
  res.json({ ok: true, message: "Assistant cache cleared" });
});

app.post("/api/assistant/message", async (req, res) => {
  try {
    const userId = String(req.body.userId || "guest_demo");
    const message = String(req.body.message || "").trim();

    if (!message) {
      return res.status(400).json({
        ok: false,
        error: "Message is required",
      });
    }

    const cacheKey = `${userId}:${message}`;
    const cached = cacheStore.get(cacheKey);

    if (cached) {
      return res.json({
        ok: true,
        cached: true,
        answer: cached.value.answer,
        intent: cached.value.intent,
        action: cached.value.action,
        toolData: cached.value.toolData,
      });
    }

    memoryStore.addMessage(userId, "user", message);

    const result = await processMessage({
      userId,
      message,
      session: memoryStore.getSession(userId),
    });

    memoryStore.addMessage(userId, "assistant", result.answer);
    cacheStore.set(cacheKey, result);

    return res.json({
      ok: true,
      cached: false,
      answer: result.answer,
      intent: result.intent,
      action: result.action,
      toolData: result.toolData,
    });
  } catch (error) {
    console.error("AUTODEAR AI error:", error);

    return res.status(500).json({
      ok: false,
      error: "AI server error",
    });
  }
});

/*
 * PAMPADU_POSTBACK_RECEIVER_V2
 *
 * Принимает GET Postback от Pampadu.
 *
 * sub1 = user_id
 * sub2 = car_id
 * sub3 = osago_session_id
 *
 * Каждый Postback сохраняется в public.osago_sessions.
 */

/*
 * AUTODEAR_OSAGO_SESSION_START_V1
 *
 * Authenticated session creation before Pampadu.
 * own   -> verified garage car
 * other -> no garage car
 *
 * No bonus awards. No policy creation.
 */
app.post(
  "/api/osago/sessions/start",
  express.json({ limit: "16kb" }),
  async (req, res) => {
    try {
      if (!supabaseServiceRole) {
        return res.status(503).json({
          ok: false,
          error: "OSAGO_STORAGE_UNAVAILABLE",
        });
      }

      const authorization = String(
        req.headers.authorization || ""
      );

      const match = authorization.match(
        /^Bearer\s+(.+)$/i
      );

      if (!match) {
        return res.status(401).json({
          ok: false,
          error: "AUTH_REQUIRED",
        });
      }

      const { data: authData, error: authError } =
        await supabaseAuth.auth.getUser(match[1]);

      if (authError || !authData?.user?.id) {
        return res.status(401).json({
          ok: false,
          error: "AUTH_INVALID",
        });
      }

      const userId = String(authData.user.id);
      const mode = String(
        req.body?.mode || ""
      ).trim();

      const carId = String(
        req.body?.carId || ""
      ).trim();

      if (mode !== "own" && mode !== "other") {
        return res.status(400).json({
          ok: false,
          error: "INVALID_PURCHASE_MODE",
        });
      }

      if (
        (mode === "own" && !carId) ||
        (mode === "other" && carId)
      ) {
        return res.status(400).json({
          ok: false,
          error: "INVALID_CAR_FOR_PURCHASE_MODE",
        });
      }

      if (mode === "own") {
        const { data: car, error: carError } =
          await supabaseServiceRole
            .from("cars")
            .select("id")
            .eq("id", carId)
            .eq("auth_user_id", userId)
            .maybeSingle();

        if (carError) {
          return res.status(500).json({
            ok: false,
            error: "OSAGO_CAR_LOOKUP_FAILED",
          });
        }

        if (!car) {
          return res.status(403).json({
            ok: false,
            error: "CAR_NOT_OWNED",
          });
        }
      }

      const crypto = require("node:crypto");

      const osagoSessionId =
        `osago_${crypto.randomUUID()}`;

      const { error: insertError } =
        await supabaseServiceRole
          .from("osago_sessions")
          .insert({
            id: osagoSessionId,
            user_id: userId,
            car_id: mode === "own" ? carId : null,
            purchase_for: mode,
            provider: "pampadu",
            status: "Pending",
            raw_payload: {
              autodear_session_origin: "authenticated_start_v1",
            },
          });

      if (insertError) {
        console.error(
          "[AUTODEAR][OSAGO_SESSION_START][DB_ERROR]",
          {
            code: insertError.code || null,
            message: insertError.message || null,
          }
        );

        return res.status(500).json({
          ok: false,
          error: "OSAGO_SESSION_CREATE_FAILED",
        });
      }

      return res.status(201).json({
        ok: true,
        osagoSessionId,
        mode,
        carId: mode === "own" ? carId : null,
      });
    } catch (error) {
      console.error(
        "[AUTODEAR][OSAGO_SESSION_START][ERROR]",
        error?.message || String(error)
      );

      return res.status(500).json({
        ok: false,
        error: "OSAGO_SESSION_START_FAILED",
      });
    }
  }
);

app.get("/api/integrations/pampadu/postback", async (req, res) => {
  const raw = req.query || {};

  function first(value) {
    if (Array.isArray(value)) {
      return String(value[0] || "").trim();
    }

    return String(value || "").trim();
  }

  // AUTODEAR_PAMPADU_POSTBACK_AUTH_V3
  // Секрет задаётся только на сервере и в кабинете Pampadu.
  const crypto = require("node:crypto");
  const expectedSecret = String(
    process.env.PAMPADU_POSTBACK_SECRET || ""
  ).trim();
  const suppliedSecret = first(raw.autodear_key);

  if (!expectedSecret) {
    return res.status(503).json({
      ok: false,
      error: "POSTBACK_AUTH_NOT_CONFIGURED",
    });
  }

  const expectedBuffer = Buffer.from(expectedSecret);
  const suppliedBuffer = Buffer.from(suppliedSecret);

  if (
    expectedBuffer.length !== suppliedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
  ) {
    return res.status(403).json({
      ok: false,
      error: "INVALID_POSTBACK_AUTH",
    });
  }

  function textOrNull(value) {
    const result = first(value);
    return result || null;
  }

  function numberOrNull(value) {
    const result = first(value);

    if (!result) {
      return null;
    }

    const normalized = result.replace(",", ".");
    const number = Number(normalized);

    return Number.isFinite(number)
      ? number
      : null;
  }

  const payload = Object.fromEntries(
    Object.entries(raw)
      .filter(([key]) => key !== "autodear_key")
      .map(([key, value]) => [
      key,
      Array.isArray(value)
        ? value.map((item) => String(item))
        : value,
    ])
  );

  /*
   * Pampadu может передавать наши sub-параметры
   * либо напрямую как sub1/sub2/sub3,
   * либо через сохранённые имена autodear_*.
   *
   * Поддерживаем оба варианта, чтобы не менять
   * уже сохранённый Postback в кабинете Pampadu.
   */
  const userId =
    first(raw.sub1) ||
    first(raw.autodear_user_id);

  const carId =
    first(raw.sub2) ||
    first(raw.autodear_car_id);

  const osagoSessionId =
    first(raw.sub3) ||
    first(raw.autodear_osago_session_id);

  const providerOrderId = first(
    raw.order_id ||
    raw.conversion_id ||
    raw.conversion ||
    ""
  );

  const status = first(raw.status);

  console.log(
    "[AUTODEAR][PAMPADU][POSTBACK]",
    JSON.stringify({
      userId: userId || null,
      carId: carId || null,
      osagoSessionId: osagoSessionId || null,
      providerOrderId: providerOrderId || null,
      status: status || null,
      payload,
    })
  );

  /*
   * Pampadu должен получить HTTP 200 даже если
   * тестовый Postback ещё не содержит наших sub1/sub2/sub3.
   */
  if (!supabaseServiceRole) {
    console.error(
      "[AUTODEAR][PAMPADU][POSTBACK_DB_ERROR]",
      "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED"
    );

    return res.status(200).json({
      ok: false,
      saved: false,
      error: "SUPABASE_SERVICE_ROLE_NOT_CONFIGURED",
    });
  }

  const uuidPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  if (!uuidPattern.test(userId)) {
    console.warn(
      "[AUTODEAR][PAMPADU][POSTBACK_SKIP]",
      "invalid sub1/user_id"
    );

    return res.status(200).json({
      ok: true,
      saved: false,
      reason: "INVALID_SUB1_USER_ID",
    });
  }

  if (!osagoSessionId) {
    return res.status(200).json({
      ok: true,
      saved: false,
      reason: "MISSING_SUB3",
    });
  }

  // Для собственного ОСАГО проверяем принадлежность машины.
  // Для покупки другому человеку carId отсутствует.
  if (carId) {
    const ownership = await supabaseServiceRole
      .from("cars")
      .select("id")
      .eq("id", carId)
      .eq("auth_user_id", userId)
      .maybeSingle();

    if (ownership.error) {
      return res.status(500).json({
        ok: false,
        error: "OSAGO_CAR_OWNERSHIP_LOOKUP_FAILED",
      });
    }

    if (!ownership.data) {
      return res.status(200).json({
        ok: true,
        saved: false,
        reason: "CAR_NOT_OWNED_BY_USER",
      });
    }
  }

  /*
   * Сначала ищем существующую сессию:
   * 1. по sub3;
   * 2. затем по order_id.
   *
   * Это позволяет корректно принимать повторные Postback
   * при изменении статуса одной и той же конверсии.
   */
  let existing = null;

  const existingByIdResult =
    await supabaseServiceRole
      .from("osago_sessions")
      .select("id,user_id,car_id,purchase_for,raw_payload")
      .eq("id", osagoSessionId)
      .maybeSingle();

  if (existingByIdResult.error) {
    console.error(
      "[AUTODEAR][PAMPADU][POSTBACK_LOOKUP_ERROR]",
      JSON.stringify({
        message: existingByIdResult.error.message,
        details: existingByIdResult.error.details,
        code: existingByIdResult.error.code,
      })
    );

    return res.status(500).json({
      ok: false,
      saved: false,
      error: "OSAGO_SESSION_LOOKUP_FAILED",
    });
  }

  existing = existingByIdResult.data || null;

  if (!existing && providerOrderId) {
    const existingByOrderResult =
      await supabaseServiceRole
        .from("osago_sessions")
        .select("id,user_id,car_id,purchase_for,raw_payload")
        .eq("order_id", providerOrderId)
        .maybeSingle();

    if (existingByOrderResult.error) {
      console.error(
        "[AUTODEAR][PAMPADU][POSTBACK_ORDER_LOOKUP_ERROR]",
        JSON.stringify({
          message: existingByOrderResult.error.message,
          details: existingByOrderResult.error.details,
          code: existingByOrderResult.error.code,
        })
      );

      return res.status(500).json({
        ok: false,
        saved: false,
        error: "OSAGO_SESSION_ORDER_LOOKUP_FAILED",
      });
    }

    existing = existingByOrderResult.data || null;
  }

  // AUTODEAR_OSAGO_LEGACY_COMPAT_V4
  // Современные сессии должны быть зарегистрированы сервером.
  // Старые приложения могут отправлять ID самостоятельно,
  // но только для собственного проверенного автомобиля.
  // Проверка секрета и владельца машины выполнена выше.
  const existingOrigin = String(
    existing?.raw_payload?.autodear_session_origin || ""
  );

  const isRegisteredOsagoSession =
    Boolean(existing) &&
    existingOrigin === "authenticated_start_v1";

  const isLegacyOsagoSession =
    Boolean(carId) &&
    (
      !existing ||
      existingOrigin === "" ||
      existingOrigin === "legacy_postback_v1"
    );

  if (
    !isRegisteredOsagoSession &&
    !isLegacyOsagoSession
  ) {
    console.warn(
      "[AUTODEAR][PAMPADU][UNREGISTERED_SESSION]"
    );

    return res.status(200).json({
      ok: true,
      saved: false,
      reason: "SESSION_NOT_REGISTERED",
    });
  }

  // Запрещаем привязку одного заказа к другой сессии.
  if (String(existing.id) !== osagoSessionId) {
    return res.status(409).json({
      ok: false,
      saved: false,
      error: "OSAGO_SESSION_MISMATCH",
    });
  }

  const expectedMode =
    carId ? "own" : "other";

  if (existing && existing.purchase_for !== expectedMode) {
    return res.status(409).json({
      ok: false,
      saved: false,
      error: "OSAGO_PURCHASE_MODE_MISMATCH",
    });
  }

  // Не разрешаем повторным событиям менять владельца
  // или автомобиль уже учтённого заказа.
  if (
    existing &&
    (
      String(existing.user_id || "") !== userId ||
      String(existing.car_id || "") !== carId
    )
  ) {
    return res.status(409).json({
      ok: false,
      saved: false,
      error: "OSAGO_SESSION_IDENTITY_CONFLICT",
    });
  }

  const sessionId =
    existing?.id || osagoSessionId;

  const previousPayload =
    existing?.raw_payload &&
    typeof existing.raw_payload === "object"
      ? existing.raw_payload
      : {};

  // Не позволяем параметрам postback менять
  // служебный признак серверной регистрации.
  const mergedPayload = {
    ...previousPayload,
    ...payload,
    autodear_session_origin:
      isRegisteredOsagoSession
        ? "authenticated_start_v1"
        : "legacy_postback_v1",
  };

  const now = new Date().toISOString();

  const sessionRow = {
    id: sessionId,
    user_id: userId,
    car_id: carId || null,
    purchase_for: carId ? "own" : "other",
    provider: "pampadu",

    offer_id:
      textOrNull(raw.offer_id),

    offer_name:
      textOrNull(raw.offer_name),

    click_id:
      textOrNull(raw.click_id),

    order_id:
      providerOrderId || null,

    status:
      status || "Pending",

    conversion_time:
      textOrNull(raw.conversion_time),

    amount:
      numberOrNull(raw.amount),

    cost:
      numberOrNull(raw.cost),

    raw_payload:
      mergedPayload,

    last_postback_at:
      now,

    updated_at:
      now,
  };

  const { data, error } =
    await supabaseServiceRole
      .from("osago_sessions")
      .upsert(
        sessionRow,
        {
          onConflict: "id",
        }
      )
      .select(
        "id,user_id,car_id,provider,offer_id,offer_name,click_id,order_id,status,conversion_time,amount,cost,last_postback_at,updated_at"
      )
      .single();

  if (error) {
    console.error(
      "[AUTODEAR][PAMPADU][POSTBACK_DB_ERROR]",
      JSON.stringify({
        message: error.message,
        details: error.details,
        hint: error.hint,
        code: error.code,
      })
    );

    return res.status(500).json({
      ok: false,
      saved: false,
      error: "OSAGO_SESSION_SAVE_FAILED",
    });
  }

  console.log(
    "[AUTODEAR][PAMPADU][POSTBACK_SAVED]",
    JSON.stringify({
      sessionId:
        data?.id || sessionId,

      userId,
      carId,

      status:
        status || null,

      orderId:
        providerOrderId || null,
    })
  );

  return res.status(200).json({
    ok: true,
    saved: true,
  });
});



// AUTODEAR_SMART_REVIEW_PUSH_V4141
// Persistent queue: only listing review notifications.
// Requires service-role access; never uses a client-supplied recipient.
let smartReviewPushRunningV4141 = false;

async function processSmartReviewPushV4141() {
  if (smartReviewPushRunningV4141 || !supabaseServiceRole) return;
  smartReviewPushRunningV4141 = true;

  try {
    const db = supabaseServiceRole;
    const { data: pending, error: loadError } = await db
      .from("notifications")
      .select("id,recipient_id,title,body,related_id,push_attempts,push_claimed_at")
      .eq("type", "listing_new_review")
      .eq("related_type", "review")
      .is("push_sent_at", null)
      .lt("push_attempts", 5)
      .order("created_at", { ascending: true })
      .limit(10);

    if (loadError) throw loadError;

    for (const row of pending || []) {
      const now = Date.now();
      const previousClaim = row.push_claimed_at
        ? new Date(row.push_claimed_at).getTime() : 0;

      // Lease prevents concurrent workers from processing the same row.
      if (previousClaim && now - previousClaim < 5 * 60 * 1000) continue;

      let claim = db.from("notifications")
        .update({
          push_claimed_at: new Date(now).toISOString(),
          push_attempts: Number(row.push_attempts || 0) + 1,
          push_last_error: null,
        })
        .eq("id", row.id)
        .is("push_sent_at", null)
        .eq("push_attempts", Number(row.push_attempts || 0));

      claim = row.push_claimed_at
        ? claim.eq("push_claimed_at", row.push_claimed_at)
        : claim.is("push_claimed_at", null);

      const { data: claimed, error: claimError } =
        await claim.select("id").maybeSingle();

      if (claimError || !claimed) continue;

      try {
        const recipient = String(row.recipient_id || "").trim();
        const owner = await resolveAdminListingOwner(recipient);
        const authId = String(owner.authUserId || "").trim();

        if (!authId || !/^[0-9a-f-]{36}$/i.test(authId)) {
          throw new Error("SELLER_AUTH_NOT_RESOLVED");
        }

        // Ensure the review actually targets this notification recipient.
        const { data: review, error: reviewError } = await db
          .from("reviews")
          .select("id,target_id,source_type,status")
          .eq("id", String(row.related_id || ""))
          .eq("source_type", "listing_interest")
          .eq("status", "published")
          .eq("target_id", recipient)
          .maybeSingle();

        if (reviewError || !review) {
          throw new Error("REVIEW_RECIPIENT_MISMATCH");
        }

        const { data: devices, error: devicesError } = await db
          .from("device_push_tokens")
          .select("expo_push_token")
          .eq("user_id", authId)
          .eq("is_active", true);

        if (devicesError) throw devicesError;

        const tokens = [...new Set(
          (devices || [])
            .map(d => String(d.expo_push_token || "").trim())
            .filter(Boolean)
        )];

        if (!tokens.length) {
          throw new Error("NO_ACTIVE_PUSH_TOKENS");
        }

        const result = await sendAutodearExpoPush({
          tokens,
          title: String(row.title || "Вам оставили отзыв"),
          body: String(row.body || "Покупатель оставил отзыв."),
          data: {
            type: "listing_new_review",
            eventType: "listing_new_review",
            targetRole: "user",
            relatedType: "review",
            relatedId: String(row.related_id),
            reviewId: String(row.related_id),
            route: "/profile/notification-center",
          },
        });

        // AUTODEAR_SMART_REVIEW_EXPO_TICKETS_V4144
        // Expo acceptance != delivery to the device.
        const tickets = Array.isArray(result?.payload?.data)
          ? result.payload.data
          : result?.payload?.data
            ? [result.payload.data]
            : [];

        const accepted = tickets.filter(
          (ticket) => ticket?.status === "ok" && ticket?.id
        );

        const rejected = tickets.filter(
          (ticket) => ticket?.status !== "ok" || !ticket?.id
        );

        if (
          result?.ok !== true ||
          !tickets.length ||
          tickets.length !== tokens.length ||
          !accepted.length
        ) {
          throw new Error("EXPO_PUSH_NO_ACCEPTED_TICKETS");
        }

        if (rejected.length) {
          console.warn(
            "[AUTODEAR][SMART_REVIEW_PUSH][PARTIAL_ACCEPTANCE]",
            {
              notificationId: row.id,
              accepted: accepted.length,
              rejected: rejected.length,
            }
          );
        }

        // At least one accepted ticket: don't blindly resend to
        // already accepted devices. Device delivery remains unverified.


        const { error: savedError } = await db.from("notifications")
          .update({
            push_sent_at: new Date().toISOString(),
            push_last_error: null,
            push_claimed_at: null,
          })
          .eq("id", row.id);

        if (savedError) throw savedError;

        console.log("[AUTODEAR][SMART_REVIEW_PUSH][SENT]", {
          notificationId: row.id,
          tokenCount: tokens.length,
        });

      } catch (sendError) {
        const message = String(sendError?.message || sendError).slice(0, 400);
        console.warn("[AUTODEAR][SMART_REVIEW_PUSH][RETRY]", {
          notificationId: row.id,
          message,
        });

        await db.from("notifications")
          .update({
            push_claimed_at: null,
            push_last_error: message,
          })
          .eq("id", row.id);
      }
    }
  } catch (error) {
    console.warn(
      "[AUTODEAR][SMART_REVIEW_PUSH][WORKER_ERROR]",
      String(error?.message || error)
    );
  } finally {
    smartReviewPushRunningV4141 = false;
  }
}


// AUTODEAR_STO_API_V39148

// AUTODEAR_STO_EVENTS_V39173
const stoApiActionsV39148 = new Map([

  // AUTODEAR_STO_VEHICLE_API_V39155

  ['create', [
    'autodear_create_sto_request_v39173',
    b => ({
      p_operation_id: b.operationId,
      p_station_id: b.stationId,
      p_car_id: b.carId,
      p_date: b.date,
      p_time: b.time,
      p_post: b.postNumber,
      p_payload: b.payload,
    })
  ]],

  ['history', [
    'autodear_get_sto_history_v39154',
    b => ({
      p_car_id: b.carId,
      p_limit: b.limit ?? 50,
    })
  ]],

  ['confirm-booking', [
    'autodear_confirm_sto_booking_v39173',
    b => ({
      p_request_id: b.requestId,
    })
  ]],

  ['request-action', [
    'autodear_sto_request_action_v39173',
    b => ({
      p_request_id: b.requestId,
      p_action: b.action,
      p_expected_updated_at: b.expectedUpdatedAt,
      p_date: b.date ?? null,
      p_time: b.time ?? null,
      p_post: b.postNumber ?? null,
    })
  ]],

  ['followup-response', [
    'autodear_sto_followup_response_v39145',
    b => ({
      p_request_id: b.requestId,
      p_notification_id: b.notificationId,
      p_response: b.response,
      p_repair_amount: b.repairAmount ?? null,
      p_odometer: b.odometer ?? null,
      p_repair_description: b.repairDescription ?? null,
    })
  ]],

  // AUTODEAR_STO_MANUAL_API_V39157

  ['manual-confirm', [
    'autodear_confirm_sto_manually_v39156',
    b => ({
      p_request_id: b.requestId,
      p_repair_amount: b.repairAmount,
      p_odometer: b.odometer ?? null,
      p_repair_description: b.repairDescription,
    })
  ]],

  // AUTODEAR_STO_RESOLUTION_API_V39159

  ['resolve-visit', [
    'autodear_resolve_sto_visit_v39173',
    b => ({
      p_request_id: b.requestId,
      p_action: b.action,
      p_reason: b.reason ?? null,
    })
  ]],

  // AUTODEAR_STO_CALENDAR_API_V39170
  ['calendar-action', [
    'autodear_sto_calendar_action_v39173',
    b => ({p_request_id: b.requestId, p_action: b.action,
      p_expected_updated_at: b.expectedUpdatedAt, p_date: b.date ?? null,
      p_time: b.time ?? null, p_post: b.postNumber ?? null})
  ]],

  // AUTODEAR_STO_DISPUTE_V39172
  ['dispute-action', [
    'autodear_sto_dispute_action_v39173',
    b => ({
      p_request_id: b.requestId,
      p_side: b.side,
      p_action: b.action,
      p_expected_updated_at: b.expectedUpdatedAt ?? null,
      p_proposal_id: b.proposalId ?? null,
      p_repair_amount: b.repairAmount ?? null,
      p_odometer: b.odometer ?? null,
      p_repair_description: b.repairDescription ?? null,
      p_reason: b.reason ?? null,
    })
  ]],

  ['finalize', [
    'autodear_complete_sto_visit_v39173',
    b => ({
      p_request_id: b.requestId,
    })
  ]],

]);


app.post('/api/sto/v39148/:action', async (req, res) => {

  res.set('Cache-Control', 'no-store');

  // Новая система пока отключена.

  if (
    process.env.AUTODEAR_STO_API_V39148_ENABLED
      !== 'true'
  ) {
    return res.status(503).json({
      ok: false,
      error: 'STO_API_DISABLED'
    });
  }


  // Разрешены только заранее определённые операции.

  const action =
    stoApiActionsV39148.get(req.params.action);

  if (!action) {
    return res.status(404).json({
      ok: false,
      error: 'STO_ACTION_UNKNOWN'
    });
  }


  try {

    // Идентификатор пользователя получаем
    // исключительно из проверенного токена.

    const auth =
      await resolveAuthenticatedUser(req);

    const actorId = auth?.user?.id;

    if (!actorId) {
      return res.status(401).json({
        ok: false,
        error: 'AUTH_REQUIRED'
      });
    }


    if (!supabaseServiceRole) {
      return res.status(503).json({
        ok: false,
        error: 'STO_SERVICE_UNAVAILABLE'
      });
    }


    const b = req.body;

    if (
      !b ||
      typeof b !== 'object' ||
      Array.isArray(b) ||
      Buffer.byteLength(
        JSON.stringify(b),
        'utf8'
      ) > 32768
    ) {
      return res.status(400).json({
        ok: false,
        error: 'STO_INVALID_BODY'
      });
    }


    const [rpc, mapArgs] = action;

    const args = {
      ...mapArgs(b),
      p_actor_id: actorId
    };


    if (
      Object.values(args).some(
        v => v === undefined
      )
    ) {
      return res.status(400).json({
        ok: false,
        error: 'STO_REQUIRED_FIELDS'
      });
    }


    // Выполняем защищённую серверную операцию.

    const { data, error } =
      await supabaseServiceRole.rpc(
        rpc,
        args
      );


    if (error) {

      const msg =
        String(error.message || '');

      const safe =
        /^STO_[A-Z0-9_]{1,80}$/.test(msg);

      const denied =
        /ACCESS_DENIED$/.test(msg);

      console.warn(
        '[AUTODEAR][STO_V39148]',
        req.params.action,
        error.code || 'UNKNOWN'
      );

      return res.status(
        safe
          ? (denied ? 403 : 409)
          : 500
      ).json({
        ok: false,
        error: safe
          ? msg
          : 'STO_OPERATION_FAILED'
      });

    }


    if (data?.ok !== true) {
      return res.status(500).json({
        ok: false,
        error: 'STO_INVALID_RESULT'
      });
    }


    return res.json(data);


  } catch (_) {

    return res.status(500).json({
      ok: false,
      error: 'STO_INTERNAL_ERROR'
    });

  }

});

// END_AUTODEAR_STO_API_V39148



// AUTODEAR_STO_PUSH_V39150

let stoPushRunningV39150 = false;

async function processStoPushV39150() {

  if (
    stoPushRunningV39150 ||
    !supabaseServiceRole ||
    process.env.AUTODEAR_STO_PUSH_V39150_ENABLED !== 'true'
  ) return;

  stoPushRunningV39150 = true;

  const db = supabaseServiceRole;

  try {

    for (let i = 0; i < 5; i++) {

      const {
        data: claim,
        error: claimError
      } = await db.rpc(
        'autodear_claim_sto_push_v39147'
      );

      if (claimError || claim?.ok !== true) {
        throw new Error('CLAIM_FAILED');
      }

      if (claim.claimed !== true) break;

      const args = {
        p_notification_id: claim.notificationId,
        p_claim_token: claim.claimToken
      };

      // AUTODEAR_STO_UNIFIED_PUSH_V391662

      const pushRole = claim.recipientRole;

      const pushType = pushRole === 'user'
        ? 'sto_visit_followup'
        : pushRole === 'business'
          ? 'sto_business_event'
          : null;

      let result = 'provider_error';

      try {

        const {
          data: ready,
          error: readyError
        } = await db.rpc(
          'autodear_prepare_sto_push_v39150',
          args
        );

        if (readyError || ready?.ok !== true) {
          throw new Error('PREPARE_FAILED');
        }

        if (ready.ready !== true) {

          result = 'visit_state_changed';

        } else if (
          !pushType ||
          claim.pushType !== pushType ||
          ready.recipientRole !== pushRole ||
          !ready.requestId ||
          ready.requestId !== claim.requestId
        ) {

          result = 'visit_state_changed';

        } else if (
          !Array.isArray(ready.tokens) ||
          !ready.tokens.length
        ) {

          result = 'no_active_tokens';

        } else {

          const response = await fetch(
            `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/send-fcm-push`,
            {
              method: 'POST',

              headers: {
                'Content-Type': 'application/json',
                apikey: supabaseServiceRoleKey,
                Authorization:
                  `Bearer ${supabaseServiceRoleKey}`
              },

              signal: AbortSignal.timeout(30000),

              body: JSON.stringify({

                title: ready.title,
                body: ready.body,
                tokens: ready.tokens,

                type: pushType,
                audience: pushRole,

                data: {

                  type: pushType,
                  targetRole: pushRole,

                  route:
                    '/profile/notification-center',

                  requestId: ready.requestId,

                  notificationId:
                    claim.notificationId,

                  relatedType: 'business_request',

                  relatedId: ready.requestId

                }

              })
            }
          );

          const payload =
            await response.json().catch(() => null);

          if (
            response.ok &&
            payload?.ok === true &&
            Number.isInteger(payload.sent) &&
            payload.sent > 0 &&
            payload.sent <= ready.tokens.length
          ) {
            result = 'accepted';
          }

        }

      } catch (error) {

        result =
          ['AbortError', 'TimeoutError'].includes(
            error?.name
          ) || error instanceof TypeError
            ? 'network_error'
            : 'provider_error';

      }

      const {
        data: finished,
        error: finishError
      } = await db.rpc(
        'autodear_finish_sto_push_v39147',
        {
          ...args,
          p_result: result
        }
      );

      if (
        finishError ||
        finished?.ok !== true
      ) {
        throw new Error('FINISH_FAILED');
      }

    }

  } catch (_) {

    console.warn(
      '[AUTODEAR][STO_PUSH_V39150] WORKER_ERROR'
    );

  } finally {

    stoPushRunningV39150 = false;

  }

}

// END_AUTODEAR_STO_PUSH_V39150

app.listen(PORT, "0.0.0.0", () => {
  // AUTODEAR V392.5: disabled unless all explicit environment gates are enabled.
  require("./autoreply/autoreplyWorkerV3925").start({db: supabaseServiceRole, client: openai});


  if (
    process.env.AUTODEAR_STO_PUSH_V39150_ENABLED
      === 'true'
  ) {

    setInterval(() => {
      void processStoPushV39150();
    }, 60000);

    console.log(
      "[AUTODEAR][STO_PUSH_V39150] ENABLED"
    );

  } else {

    console.log(
      "[AUTODEAR][STO_PUSH_V39150] DISABLED"
    );

  }


  // AUTODEAR_SUBSCRIPTION_310_V107: OFF until explicit env flag.
  startSubscriptionReminder310({
    db: supabaseServiceRole,
    sendPush: sendAutodearExpoPush,
  });

  // AUTODEAR_SMART_REVIEW_PUSH_V4141_START
  setTimeout(() => {
    void processSmartReviewPushV4141();
    setInterval(() => {
      void processSmartReviewPushV4141();
    }, 60000);
  }, 10000);

  console.log(`AUTODEAR AI Server started on port ${PORT}`);

  startCustomerBookingReminderScheduler();
startBusinessTomorrowReminderScheduler();
  startAutodearListingPricePlanScheduler();
  if (process.env.STAFF_SERVICE_QUEUE_V3561_ENABLED === "true") {
    startStaffQueueWorkerV3561F2();
    console.log("[AUTODEAR][STAFF_QUEUE][ENABLED]");
  } else {
    console.log("[AUTODEAR][STAFF_QUEUE][DISABLED_LEGACY_API]");
  }
});
