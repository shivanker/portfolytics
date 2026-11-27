import { ConnectionMethod, ConnectionStatus, SnapTradeAuthMode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decryptSecret, encryptSecret } from "@/lib/security/crypto";
import {
  getSnapTradeClientInfo,
  generateConnectionPortalUrl,
  isSnapTradeAuthError,
  registerSnapTradeUser,
  SnapTradeRequestError,
  type SnapTradeCredentials,
  type SnapTradeUserAuth
} from "@/lib/snaptrade/client";

export async function saveSnapTradeByokCredentials(params: {
  userId: string;
  clientId: string;
  consumerKey: string;
  authMode?: SnapTradeAuthMode;
}) {
  const authMode = params.authMode ?? SnapTradeAuthMode.COMMERCIAL;
  const existingUser = await prisma.user.findUniqueOrThrow({ where: { id: params.userId } });

  // Cursors and ledger identities belong to this provider identity. Replacing it
  // needs a deliberate migration rather than reusing a different owner's history.
  if (
    existingUser.snapTradeClientIdEnc &&
    (existingUser.snapTradeAuthMode !== authMode ||
      decryptSecret(existingUser.snapTradeClientIdEnc) !== params.clientId)
  ) {
    throw Object.assign(
      new Error("Use a separate Portfolytics login for a different SnapTrade client ID or account type."),
      { status: 409 }
    );
  }

  try {
    await getSnapTradeClientInfo({ clientId: params.clientId, consumerKey: params.consumerKey });
  } catch (error) {
    if (isSnapTradeAuthError(error)) {
      throw Object.assign(new Error("SnapTrade rejected these credentials. Check your client ID and consumer key."), { status: 400 });
    }
    throw error;
  }

  let snapTradeUserId: string | null = null;
  let snapTradeUserSecretEnc: string | null = null;
  let portal: Awaited<ReturnType<typeof generateConnectionPortalUrl>> | undefined;
  if (authMode === SnapTradeAuthMode.PERSONAL) {
    // This also verifies that the selected key can authenticate without a
    // Commercial user. Return the short-lived link for immediate onboarding.
    try {
      portal = await generateConnectionPortalUrl({
        credentials: { clientId: params.clientId, consumerKey: params.consumerKey },
        auth: { mode: "PERSONAL" }
      });
    } catch (error) {
      if (error instanceof SnapTradeRequestError) {
        console.warn("SnapTrade Personal portal request failed", {
          upstreamStatus: error.upstreamStatus,
          requestId: error.requestId,
          code: error.upstreamCode,
          detail: error.detail
        });
        const reason = error.detail ? ` ${error.detail}` : " Please try again.";
        const reference = error.requestId ? ` Reference: ${error.requestId}.` : "";
        throw Object.assign(new Error(`SnapTrade could not create a broker link (HTTP ${error.upstreamStatus}${error.upstreamCode ? `, code ${error.upstreamCode}` : ""}).${reason}${reference}`), { status: 400 });
      }
      throw error;
    }
  }
  if (authMode === SnapTradeAuthMode.COMMERCIAL) {
    snapTradeUserId = existingUser.snapTradeUserId;
    snapTradeUserSecretEnc = existingUser.snapTradeUserSecretEnc;
    if (!snapTradeUserId || !snapTradeUserSecretEnc) {
      snapTradeUserId = `portfolytics_${params.userId}`;
      const registered = await registerSnapTradeUser(
        { clientId: params.clientId, consumerKey: params.consumerKey },
        snapTradeUserId
      );
      snapTradeUserSecretEnc = encryptSecret(registered.userSecret);
    }
  }

  return prisma.$transaction(async (tx) => {
    // Compare the previously read credential state so concurrent first-time saves
    // cannot replace one another after their external validation calls finish.
    const saved = await tx.user.updateMany({
      where: {
        id: params.userId,
        snapTradeAuthMode: existingUser.snapTradeAuthMode,
        snapTradeClientIdEnc: existingUser.snapTradeClientIdEnc,
        snapTradeConsumerKeyEnc: existingUser.snapTradeConsumerKeyEnc,
        snapTradeUserId: existingUser.snapTradeUserId,
        snapTradeUserSecretEnc: existingUser.snapTradeUserSecretEnc
      },
      data: {
        snapTradeAuthMode: authMode,
        snapTradeClientIdEnc: encryptSecret(params.clientId),
        snapTradeConsumerKeyEnc: encryptSecret(params.consumerKey),
        snapTradeUserId,
        snapTradeUserSecretEnc
      }
    });
    if (saved.count !== 1) {
      throw Object.assign(new Error("SnapTrade credentials changed while saving. Reload Settings and try again."), { status: 409 });
    }

    const snapTradeInstitution = await tx.institution.upsert({
      where: { slug: "snaptrade" },
      update: { name: "SnapTrade" },
      create: { slug: "snaptrade", name: "SnapTrade" }
    });
    const connection = await tx.brokerConnection.upsert({
      where: {
        userId_institutionId_method_externalId: {
          userId: params.userId,
          institutionId: snapTradeInstitution.id,
          method: ConnectionMethod.SNAPTRADE,
          externalId: "snaptrade-byok"
        }
      },
      // Re-saving credentials must not erase sync health or stop scheduling.
      update: { displayName: "SnapTrade BYOK" },
      create: {
        userId: params.userId,
        institutionId: snapTradeInstitution.id,
        method: ConnectionMethod.SNAPTRADE,
        status: ConnectionStatus.NEEDS_SETUP,
        displayName: "SnapTrade BYOK",
        externalId: "snaptrade-byok"
      }
    });

    // Freshly validated credentials make a broken connection eligible for retry.
    await tx.brokerConnection.updateMany({
      where: { id: connection.id, userId: params.userId, status: ConnectionStatus.BROKEN },
      data: { status: ConnectionStatus.STALE, consecutiveFailures: 0 }
    });

    return {
      portal,
      user: await tx.user.findUniqueOrThrow({ where: { id: params.userId } }),
      connection: await tx.brokerConnection.findUniqueOrThrow({ where: { id: connection.id } })
    };
  });
}

export async function loadSnapTradeAuth(userId: string): Promise<{
  credentials: SnapTradeCredentials;
  auth: SnapTradeUserAuth;
}> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.snapTradeClientIdEnc || !user.snapTradeConsumerKeyEnc) {
    throw Object.assign(new Error("SnapTrade BYOK credentials are not configured"), { status: 400 });
  }

  const credentials = {
    clientId: decryptSecret(user.snapTradeClientIdEnc),
    consumerKey: decryptSecret(user.snapTradeConsumerKeyEnc)
  };
  if (user.snapTradeAuthMode === SnapTradeAuthMode.PERSONAL) {
    return { credentials, auth: { mode: "PERSONAL" } };
  }
  if (!user.snapTradeUserId || !user.snapTradeUserSecretEnc) {
    throw Object.assign(new Error("SnapTrade Commercial user setup is incomplete. Save your credentials again."), { status: 400 });
  }

  return {
    credentials,
    auth: {
      mode: "COMMERCIAL",
      userId: user.snapTradeUserId,
      userSecret: decryptSecret(user.snapTradeUserSecretEnc)
    }
  };
}

export async function createSnapTradePortalLink(params: { userId: string; broker?: string }) {
  const { credentials, auth } = await loadSnapTradeAuth(params.userId);
  return generateConnectionPortalUrl({ credentials, auth, broker: params.broker });
}
