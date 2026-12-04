const { buildStripeTerminalReaderService } = require("./stripeTerminalReaders");
const { query, fail } = require("./mollieTerminalPayments");

function buildMollieTerminalReaders({ pool, buildStore, transaction, connectionInfo, api }) {
  const store = buildStore(pool);
  const first = async (sql, values) => (await query(pool, sql, values))[0] || null;
  const staffStore = {
    findUserByIdAndShop: ({ id, shopId }) => first("SELECT id,shopid,access,status FROM users WHERE id=? AND shopid=?", [id, shopId]),
    findServicePointByIdAndShop: ({ id, shopId }) => first("SELECT id,shopid,type,is_active FROM service_points WHERE id=? AND shopid=?", [id, shopId]),
  };
  const readers = buildStripeTerminalReaderService({ terminalStore: store, staffStore });
  async function refreshReaders(input) {
    const { shopId } = input;
    const info = await connectionInfo(shopId);
    if (!info?.profileId) fail("TERMINAL_MOLLIE_NOT_READY");
    const devices = [];
    let from;
    const seen = new Set();
    do {
      const page = await api(shopId, "/v2/terminals", { organizationId: info.organizationId, testMode: info.testMode,
        query: { limit: 250, ...(from && { from }) } });
      if (!Array.isArray(page?._embedded?.terminals)) fail("TERMINAL_RECOVERY_REQUIRED");
      for (const device of page._embedded.terminals) {
        if (device.profileId !== info.profileId || device.mode !== (info.testMode ? "test" : "live")) continue;
        if (!/^term_[A-Za-z0-9]+$/.test(device.id)) fail("TERMINAL_RECOVERY_REQUIRED");
        devices.push(device);
      }
      if (!page._links?.next?.href) break;
      from = new URL(page._links.next.href).searchParams.get("from");
      if (!/^term_[A-Za-z0-9]+$/.test(from) || seen.has(from)) fail("TERMINAL_RECOVERY_REQUIRED");
      seen.add(from);
    } while (from);
    await transaction(async db => {
      await query(db, "SELECT id FROM shop WHERE id=? FOR UPDATE", [shopId]);
      const [current] = await query(db, "SELECT organization_id,profile_id FROM mollie_connections WHERE shopid=? FOR UPDATE", [shopId]);
      if (current?.organization_id !== info.organizationId || current.profile_id !== info.profileId) fail("TERMINAL_MOLLIE_NOT_READY");
      await query(db, "UPDATE stripe_terminal_readers SET status='offline' WHERE shopid=? AND provider='mollie'", [shopId]);
      for (const device of devices) {
        const status = device.status === "active" ? "online" : "offline";
        await query(db, `INSERT INTO stripe_terminal_readers
          (shopid,provider,mollie_terminal_id,mollie_profile_id,mollie_test_mode,label,serial_number,device_type,status)
          VALUES (?,'mollie',?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE label=VALUES(label),serial_number=VALUES(serial_number),
          device_type=VALUES(device_type),status=VALUES(status),mollie_profile_id=VALUES(mollie_profile_id)`,
          [shopId, device.id, info.profileId, Number(info.testMode), device.description || device.id,
            device.serialNumber || null, device.model || null, status]);
      }
    });
    return readers.listReaders(input);
  }
  return {
    listReaders: readers.listReaders, assignReader: readers.assignReader, setReaderActive: readers.setReaderActive,
    getCurrentReader: readers.getCurrentReader, refreshReaders,
    async kioskReader({ shopId, servicePointId }) {
      const reader = await store.findAssignedReaderByServicePoint({ shopId, servicePointId });
      return reader && { id: reader.id, label: reader.label, status: reader.status, provider: "mollie", providerTerminalId: reader.mollie_terminal_id };
    },
  };
}
module.exports = { buildMollieTerminalReaders };
