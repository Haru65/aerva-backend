function getPayloadSsid(payload) {
    if (!payload || typeof payload !== "object") return null;

    const candidates = [
        payload.ssid,
        payload.SSID,
        payload.wifi_ssid,
        payload.wifi?.ssid,
        payload.network?.ssid,
        payload.diag?.ssid
    ];
    const ssid = candidates.find(value => typeof value === "string" && value.trim());
    return ssid?.trim() || null;
}

module.exports = { getPayloadSsid };
