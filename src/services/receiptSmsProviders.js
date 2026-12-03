const textBeeId = /^[a-f0-9]{24}$/i;
const twilioId = /^SM[a-f0-9]{32}$/i;
const textBeeUrl = "https://api.textbee.dev/api/v1/gateway";

const requestJson = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(6000) });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const buildReceiptSmsProviders = ({ config, request = requestJson, now = Date.now }) => {
  const textBeeAvailable = ({ apiKey, deviceId }) => Boolean(apiKey && textBeeId.test(deviceId || ""));
  const twilioAvailable = ({ accountSid, authToken, from }) =>
    /^AC[a-f0-9]{32}$/i.test(accountSid || "") && Boolean(authToken && from);
  const textBeeRequest = (cfg, path, init) => request(new URL(textBeeUrl + path), {
    ...init, headers: { "x-api-key": cfg.apiKey, "Content-Type": "application/json" },
  });
  const twilioRequest = (cfg, path, init) => request(new URL(
    `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/${path}.json`,
  ), {
    ...init,
    headers: {
      Authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
  });
  const twilioState = value => {
    if (["accepted", "queued", "sending"].includes(value)) return "pending";
    if (["sent", "delivered"].includes(value)) return value;
    if (["failed", "undelivered", "canceled"].includes(value)) return "failed";
    return "uncertain";
  };
  return {
    available: () => textBeeAvailable(config()) || twilioAvailable(config()),
    textbee: {
      async send(phone, message) {
        const cfg = config();
        if (!textBeeAvailable(cfg)) return { state: "rejected" };
        try {
          const result = await textBeeRequest(cfg, `/devices/${cfg.deviceId}`, { method: "GET" });
          const device = result.body?.data;
          const age = now() - Date.parse(device?.lastHeartbeat);
          const heartbeatMinutes = Math.max(2, Number(device?.heartbeatIntervalMinutes) || 5);
          if (result.status !== 200 || device?.enabled !== true ||
              !Number.isFinite(age) || age > heartbeatMinutes * 2 * 60000) return { state: "rejected" };
        } catch (_) {
          return { state: "rejected" };
        }
        try {
          const result = await textBeeRequest(cfg, "/send-sms", {
            method: "POST", body: JSON.stringify({ deviceId: cfg.deviceId, recipients: [phone], message }),
          });
          const id = result.body?.data?.smsBatchId;
          if (result.status === 200 && result.body?.data?.success === true && textBeeId.test(id || "")) {
            return { state: "pending", id, deviceId: cfg.deviceId };
          }
          // A timeout, proxy error or malformed success may follow a queued send.
          if ([401, 429].includes(result.status)) return { state: "rejected" };
        } catch (_) { /* The POST may have reached TextBee. */ }
        return { state: "uncertain" };
      },
      async status(batchId, deviceId = config().deviceId) {
        const cfg = config();
        if (!cfg.apiKey || !textBeeId.test(batchId || "") || !textBeeId.test(deviceId || "")) return null;
        const result = await textBeeRequest(cfg, `/devices/${deviceId}/sms-batch/${batchId}`, { method: "GET" });
        const messages = result.body?.data?.messages;
        if (result.status !== 200 || messages?.length !== 1) return null;
        const { status, errorCode } = messages[0];
        if (["pending", "dispatched"].includes(status)) return "pending";
        if (["sent", "delivered"].includes(status)) return status;
        // Only failures known to precede a send can trigger a second provider.
        if (status === "failed" && ["PERMISSION_DENIED", "SIM_SLOT_EMPTY"].includes(errorCode)) return "rejected";
        return "uncertain";
      },
    },
    twilio: {
      async send(phone, message) {
        const cfg = config();
        if (!twilioAvailable(cfg)) return { state: "failed" };
        try {
          const result = await twilioRequest(cfg, "Messages", {
            method: "POST", body: new URLSearchParams({ To: phone, From: cfg.from, Body: message }),
          });
          const id = result.body?.sid;
          if (result.status === 201 && twilioId.test(id || "")) return { state: twilioState(result.body.status), id };
          if (result.status >= 400 && result.status < 500) return { state: "failed" };
        } catch (_) { /* Twilio may have accepted the send before the connection closed. */ }
        return { state: "uncertain" };
      },
      async status(id) {
        const cfg = config();
        if (!twilioAvailable(cfg) || !twilioId.test(id || "")) return null;
        const result = await twilioRequest(cfg, `Messages/${id}`, { method: "GET" });
        return result.status === 200 ? twilioState(result.body?.status) : null;
      },
    },
  };
};

module.exports = { buildReceiptSmsProviders };
