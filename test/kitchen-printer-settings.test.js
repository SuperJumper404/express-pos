const assert = require("node:assert/strict");
const { test } = require("node:test");

const shopId = 42;
const destinationsForStaff = [{ name: "Cuisine", ip: "192.168.1.20" }];
const shop = {
  kitchen_printer_mode: "smartprint",
  kitchen_printer_ip: "192.168.1.20",
  kitchen_printer_destinations: JSON.stringify(destinationsForStaff),
};
const writes = [];
const mock = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
mock("../src/config/db", {
  query(sql, values, callback) {
    if (sql.startsWith("SELECT users.id")) return callback(null, [
      { id: 11, access: 1, status: 1 },
      { id: 12, access: 1, status: 1 },
    ]);
    if (sql.startsWith("SELECT")) return callback(null, [shop]);
    assert.equal((sql.match(/\?/g) || []).length, values.length);
    writes.push({ sql, values });
    callback(null, { affectedRows: 1 });
  },
});
mock("../src/modules/m_servicePoints", { findSystemPoint: async () => null });
mock("../src/modules/m_orders", {});
const { getShopInfoClickAndCollect, updateShopInfo } = require("../src/controllers/c_shop");
const { addPrintingJob, getPrintingJob } = require("../src/controllers/c_printing");

function response() {
  return {
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    type(value) { this.contentType = value; return this; },
    send(payload) { this.payload = payload; return this; },
  };
}

test("saves the validated kitchen destination on the authenticated shop", async () => {
  const res = response();
  await updateShopInfo({ shopid: shopId, body: {
    kitchen_printer_mode: "smartprint",
    kitchen_printer_ip: " 10.0.0.5 ",
  } }, res);
  assert.equal(res.statusCode, 200);
  assert.match(writes.at(-1).sql, /kitchen_printer_mode = \?, kitchen_printer_ip = \?/);
  assert.deepEqual(writes.at(-1).values.slice(-3), ["smartprint", "10.0.0.5", shopId]);

  const cloud = response();
  await updateShopInfo({ shopid: shopId, body: { kitchen_printer_mode: "cloud" } }, cloud);
  assert.equal(cloud.statusCode, 200);
  assert.deepEqual(writes.at(-1).values.slice(-3), ["cloud", null, shopId]);

  const status = response();
  await updateShopInfo({ shopid: shopId, body: { kitchen_closed: 1 } }, status);
  assert.equal(status.statusCode, 200);
  assert.doesNotMatch(writes.at(-1).sql, /kitchen_printer_mode/);
});

test("saves separate named SmartPrint agents and rejects repeated addresses in one group", async () => {
  const destinations = [{ name: "Comptoir", ip: "192.168.1.20" }, { name: "Arrière-caisse", ip: "192.168.1.21" }];
  const saved = response();
  await updateShopInfo({ shopid: shopId, body: { cash_printer_destinations: destinations } }, saved);
  assert.equal(saved.statusCode, 200);
  assert.match(writes.at(-1).sql, /cash_printer_destinations = \?/);
  assert.deepEqual(writes.at(-1).values.slice(-2), [JSON.stringify(destinations), shopId]);

  const duplicate = response();
  const previous = writes.length;
  await updateShopInfo({ shopid: shopId, body: { cash_printer_destinations: [destinations[0], destinations[0]] } }, duplicate);
  assert.equal(duplicate.statusCode, 400);
  assert.equal(writes.length, previous);
});

test("saves cash assignments and rejects assigning the same user to a second cash printer", async () => {
  const destinations = [
    { name: "Comptoir", ip: "192.168.1.20", userIds: [11] },
    { name: "Arrière-caisse", ip: "192.168.1.21", userIds: [12] },
  ];
  const update = async (value) => {
    const res = response();
    await updateShopInfo({ shopid: shopId, body: { cash_printer_destinations: value } }, res);
    return res.statusCode;
  };
  assert.equal(await update(destinations), 200);
  assert.deepEqual(writes.at(-1).values.slice(-2), [JSON.stringify(destinations), shopId]);
  const previous = writes.length;
  assert.equal(await update([destinations[0], { ...destinations[1], userIds: [11] }]), 400);
  assert.equal(await update([{ ...destinations[0], userIds: [99] }]), 400);
  assert.equal(writes.length, previous);
});

test("rejects localhost, public or malformed IPs and unknown modes", async () => {
  const writeCount = writes.length;
  for (const ip of ["", "127.0.0.1", "8.8.8.8", "192.168.1.02", "192.168.1.5:8989", "10.0.0.256"]) {
    const res = response();
    await updateShopInfo({ shopid: shopId, body: {
      kitchen_printer_mode: "smartprint", kitchen_printer_ip: ip,
    } }, res);
    assert.equal(res.statusCode, 400, ip);
  }
  const res = response();
  await updateShopInfo({ shopid: shopId, body: { kitchen_printer_mode: "invalid" } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(writes.length, writeCount);
});

test("only matching staff and service point sessions receive the shared IP", async () => {
  for (const session of [
    { shopid: shopId, sessionSubject: "staff" },
    { shopid: shopId, sessionSubject: "service_point" },
    { shopid: 43, sessionSubject: "staff" },
    {},
  ]) {
    const res = response();
    await getShopInfoClickAndCollect({ ...session, params: { shopid: String(shopId) } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data.kitchen_printer_ip,
      session.shopid === shopId ? shop.kitchen_printer_ip : undefined);
    assert.deepEqual(res.payload.data.kitchen_printer_destinations,
      session.shopid === shopId ? destinationsForStaff : undefined);
  }
});

test("delivery contacts reach both cloud printers without being copied to logs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const xml = "<PrintRequestInfo><text>0612345678 - 18 rue des Lilas</text></PrintRequestInfo>";
  for (const ticketType of ["commande", "caisse"]) {
    await addPrintingJob({ shopid: shopId, body: { requete: xml, ticketType } }, response());
    const printed = response();
    await getPrintingJob({ body: { ID: String(shopId), Name: ticketType } }, printed);
    assert.equal(printed.payload, xml);
  }
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /0612345678|rue des Lilas/);
});

test("Epson polls for kitchen XML and acknowledgements leave the queue intact", async () => {
  const xml = "<PrintRequestInfo><ePOSPrint/></PrintRequestInfo>";
  for (const ticketType of ["caisse", "commande"]) {
    await addPrintingJob({ shopid: shopId, body: { requete: xml, ticketType } }, response());
  }
  await addPrintingJob({ shopid: shopId, body: {
    requete: "<PrintRequestInfo><ePOSPrint>Commande suivante</ePOSPrint></PrintRequestInfo>",
    ticketType: "commande",
  } }, response());
  const poll = async (ConnectionType) => {
    const res = response();
    await getPrintingJob({
      query: { mode: "epson-kitchen" },
      body: { ID: String(shopId), ConnectionType },
    }, res);
    assert.equal(res.contentType, "text/xml");
    return res.payload;
  };
  assert.equal(await poll("SetResponse"), "");
  assert.equal(await poll("GetRequest"), '<PrintRequestInfo Version="1.00"><ePOSPrint/></PrintRequestInfo>');
  assert.match(await poll("GetRequest"), /Commande suivante/);
  assert.equal(await poll("GetRequest"), "");

  const legacy = response();
  await getPrintingJob({ body: { ID: String(shopId), Name: "caisse" } }, legacy);
  assert.equal(legacy.payload, xml);
});
