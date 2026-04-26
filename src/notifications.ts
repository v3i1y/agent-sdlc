import type { NotificationChannel, SdlcConfig } from "./config.js";

export type RunNotificationStatus = "completed" | "no-work" | "failed" | "interrupted";

export type RunNotification = {
  repo: string;
  root: string;
  epicId: number;
  status: RunNotificationStatus;
  iterations: number;
  error?: {
    code: string;
    message: string;
  };
};

export type NotificationResult = {
  channel: NotificationChannel["type"];
  name?: string;
  ok: boolean;
  error?: string;
};

export async function sendRunNotifications(config: SdlcConfig, notification: RunNotification): Promise<NotificationResult[]> {
  if (!config.notifications.enabled || config.notifications.channels.length === 0) return [];
  return Promise.all(config.notifications.channels.map((channel) => sendNotificationChannel(channel, notification)));
}

async function sendNotificationChannel(channel: NotificationChannel, notification: RunNotification): Promise<NotificationResult> {
  try {
    if (channel.type === "telegram") {
      await sendTelegramNotification(channel, notification);
      return { channel: "telegram", name: channel.name ?? undefined, ok: true };
    }
    return { channel: channel.type, name: channel.name ?? undefined, ok: false, error: `Unsupported channel ${channel.type}` };
  } catch (error) {
    return {
      channel: channel.type,
      name: channel.name ?? undefined,
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function sendTelegramNotification(channel: Extract<NotificationChannel, { type: "telegram" }>, notification: RunNotification): Promise<void> {
  const token = resolveConfiguredValue(channel.botToken, channel.botTokenEnv, "Telegram bot token");
  const chatId = resolveConfiguredValue(channel.chatId === undefined ? undefined : String(channel.chatId), channel.chatIdEnv, "Telegram chat id");
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text: formatTelegramMessage(notification),
    disable_notification: channel.disableNotification
  };
  if (channel.parseMode) body.parse_mode = channel.parseMode;

  const response = await fetch(`${channel.apiBaseUrl.replace(/\/+$/, "")}/bot${token}/sendMessage`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    signal: AbortSignal.timeout(channel.timeoutMs),
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(`Telegram sendMessage failed with ${response.status}${details ? `: ${details}` : ""}`);
  }
}

function resolveConfiguredValue(value: string | undefined | null, envName: string | undefined | null, label: string): string {
  if (value) return value;
  if (envName && process.env[envName]) return process.env[envName]!;
  throw new Error(`${label} is not configured.`);
}

function formatTelegramMessage(notification: RunNotification): string {
  const status = notification.status === "completed" ? "completed" : notification.status === "no-work" ? "completed with no eligible work" : notification.status;
  const lines = [
    `SDLC run ${status}`,
    `repo: ${notification.repo}`,
    `epic: ${notification.epicId}`,
    `iterations: ${notification.iterations}`
  ];
  if (notification.error) {
    lines.push(`error: ${notification.error.code}: ${notification.error.message}`);
  }
  return lines.join("\n");
}
