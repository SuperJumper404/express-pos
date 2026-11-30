const DomainError = require("../helpers/domainError");
const { createHash } = require("node:crypto");
const { normalizeAddress, buildDeliveryTokenCodec, validateAddressResolution, signAddressResolution } = require("../helpers/deliveryAddress");
const { isGoogleReference, toStoredAddress } = require("../helpers/deliveryAddressStorage");

const invalid = () => new DomainError(400, "CUSTOMER_REQUEST_INVALID", "Invalid customer request");
const missing = () => new DomainError(404, "CUSTOMER_NOT_FOUND", "Customer not found");
const addressMissing = () => new DomainError(404, "CUSTOMER_ADDRESS_NOT_FOUND", "Customer address not found");
const validateId = value => {
  if (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n) throw invalid();
};
const validateShop = shopId => {
  if (!Number.isInteger(shopId) || shopId < 1 || shopId > 2147483647) throw invalid();
};
const text = (value, max) => {
  if (typeof value !== "string" || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw invalid();
  return value.trim().normalize("NFC");
};
const customerColumns = "CAST(id AS CHAR) AS id, shopid, name, contact_phone, contact_email, next_address_number, CAST(default_address_id AS CHAR) AS default_address_id, delivery_addresses_imported";
const addressColumns = "CAST(id AS CHAR) AS id, CAST(customer_id AS CHAR) AS customer_id, label_number, address_snapshot, postal_key, staff_only, DATE_FORMAT(last_used_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS last_used_at";
const profileView = row => ({ id: row.id, shopId: row.shopid, name: row.name, contactPhone: row.contact_phone, contactEmail: row.contact_email });
const snapshotOf = row => typeof row.address_snapshot === "string" ? JSON.parse(row.address_snapshot) : row.address_snapshot;
const addressView = (row, customer) => ({ id: row.id, customerId: row.customer_id, label: `Adresse ${row.label_number}`,
  isDefault: row.id === customer.default_address_id, lastUsedAt: row.last_used_at || null,
  addressSnapshot: snapshotOf(row) });

const addressPart = value => String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const addressUnit = value => [value.complement, value.building, value.floor].map(addressPart);
const postalKey = value => {
  const postal = [value.street || value.line1, value.postalCode, value.city, value.country || "FR"].map(addressPart);
  return postal.every(Boolean) ? createHash("sha256").update(JSON.stringify([...postal, ...addressUnit(value)])).digest("hex") : null;
};
const sameBookAddress = (row, snapshot, key) => {
  const saved = snapshotOf(row);
  if (key && (row.postal_key || postalKey(saved)) === key) return true;
  return isGoogleReference(saved) && isGoogleReference(snapshot) && saved.placeId === snapshot.placeId
    && addressUnit(saved).every((part, index) => part === addressUnit(snapshot)[index]);
};

const buildSqlCustomersRepository = ({ pool = require("../config/dbPool") } = {}) => ({
  resolvePhone: scope => {
    const { buildCustomerPhoneService, buildSqlCustomerPhoneRepository } = require("./m_customerPhone");
    return buildCustomerPhoneService({ repository: buildSqlCustomerPhoneRepository({ pool }) }).resolve(scope);
  },
  async getCustomer({ shopId, customerId, connection }) {
    const [[row]] = await connection.query(`SELECT ${customerColumns} FROM customers WHERE shopid = ? AND id = ? FOR UPDATE`, [shopId, customerId]);
    return row;
  },
  async listAddresses({ shopId, customerId, connection }) {
    const [rows] = await connection.query(`SELECT ${addressColumns} FROM customer_addresses WHERE shopid = ? AND customer_id = ? ORDER BY last_used_at DESC, last_delivery_id DESC, label_number`, [shopId, customerId]);
    return rows;
  },
  async getAddress({ shopId, customerId, addressId, connection }) {
    const [[row]] = await connection.query(`SELECT ${addressColumns} FROM customer_addresses WHERE shopid = ? AND customer_id = ? AND id = ?`, [shopId, customerId, addressId]);
    return row;
  },
  async insertAddress({ shopId, customerId, labelNumber, addressSnapshot, postalKey = null, lastUsedAt = null, deliveryId = null, staffOnly = false, connection }) {
    await connection.query("INSERT INTO customer_addresses (shopid,customer_id,label_number,address_snapshot,postal_key,last_used_at,last_delivery_id,staff_only) VALUES (?,?,?,?,?,?,?,?)",
      [shopId, customerId, labelNumber, JSON.stringify(addressSnapshot), postalKey, lastUsedAt, deliveryId, Number(staffOnly)]);
    // mysql2's numeric insertId can already be rounded; read on this exact connection.
    const [[row]] = await connection.query("SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id");
    return row.id;
  },
  updateAddress: ({ shopId, customerId, addressId, addressSnapshot, postalKey, connection }) => connection.query(
    "UPDATE customer_addresses SET address_snapshot = ?, postal_key = ?, updated_at = UTC_TIMESTAMP() WHERE shopid = ? AND customer_id = ? AND id = ?",
    [JSON.stringify(addressSnapshot), postalKey, shopId, customerId, addressId]),
  touchAddress: ({ shopId, customerId, addressId, postalKey, lastUsedAt, deliveryId, connection }) => connection.query(
    `UPDATE customer_addresses SET postal_key=COALESCE(postal_key,?),
      last_delivery_id=IF(last_used_at IS NULL OR last_used_at < ? OR (last_used_at = ? AND COALESCE(last_delivery_id,0) < ?),COALESCE(?,last_delivery_id),last_delivery_id),
      last_used_at=IF(? IS NULL,last_used_at,GREATEST(?,COALESCE(last_used_at,?))) WHERE shopid=? AND customer_id=? AND id=?`,
    [postalKey, lastUsedAt, lastUsedAt, deliveryId, deliveryId, lastUsedAt, lastUsedAt, lastUsedAt, shopId, customerId, addressId]),
  publishAddress: ({ shopId, customerId, addressId, addressSnapshot, postalKey, connection }) => connection.query(
    "UPDATE customer_addresses SET staff_only = 0, address_snapshot = ?, postal_key = COALESCE(?, postal_key) WHERE shopid = ? AND customer_id = ? AND id = ?",
    [JSON.stringify(addressSnapshot), postalKey, shopId, customerId, addressId]),
  async deliveryAddresses({ shopId, customerId, connection }) {
    const [rows] = await connection.query(`SELECT CAST(d.id AS CHAR) AS id, d.address_snapshot,
      DATE_FORMAT(d.created_at, '%Y-%m-%d %H:%i:%s.%f') AS last_used_at, d.customer_account_id = ? AS personal
      FROM deliveries d
      LEFT JOIN orders o ON o.shopid=d.shopid AND o.id=d.origin_order_id
      LEFT JOIN archives a ON a.shopid=d.shopid AND a.delivery_id=d.id
      WHERE d.shopid=? AND COALESCE(d.customer_account_id,o.customer_profile_id,a.customer_profile_id)=?
        AND d.delivery_status NOT IN ('canceled','failed')
        AND (COALESCE(o.payment_status,a.payment_status) IN ('paid','refunded')
          OR (COALESCE(o.payment_status,a.payment_status) = 'unpaid'
            AND COALESCE(o.payment_provider,a.payment_provider,'') <> 'stripe'))
      ORDER BY d.created_at DESC, d.id DESC`, [customerId, shopId, customerId]);
    return rows;
  },
  markDeliveryAddressesImported: ({ shopId, customerId, connection }) => connection.query(
    "UPDATE customers SET delivery_addresses_imported=1 WHERE shopid=? AND id=?", [shopId, customerId]),
  updateCustomerAddresses: ({ shopId, customerId, nextAddressNumber, defaultAddressId, connection }) => connection.query(
    "UPDATE customers SET next_address_number = ?, default_address_id = ?, updated_at = UTC_TIMESTAMP() WHERE shopid = ? AND id = ?", [nextAddressNumber, defaultAddressId, shopId, customerId]),
  deleteAddress: ({ shopId, customerId, addressId, connection }) => connection.query("DELETE FROM customer_addresses WHERE shopid = ? AND customer_id = ? AND id = ?", [shopId, customerId, addressId]),
  async searchProfiles({ shopId, query }) {
    const pattern = `%${query.replace(/[!%_]/g, value => `!${value}`)}%`;
    const digits = query.replace(/[\s().-]/g, '').replace(/^00/, '+');
    const phoneQuery = /^\+?\d{3,}$/.test(digits);
    const alternate = /^0[1-9]/.test(digits) ? `+33${digits.slice(1)}`
      : digits.startsWith('+33') ? `0${digits.slice(3)}` : digits;
    const phoneFilter = phoneQuery ? " OR REGEXP_REPLACE(TRIM(contact_phone),'[[:space:]().-]','') LIKE ? OR REGEXP_REPLACE(TRIM(contact_phone),'[[:space:]().-]','') LIKE ?" : "";
    const [rows] = await pool.query(`SELECT ${customerColumns} FROM customers WHERE shopid = ? AND
      (name LIKE ? ESCAPE '!' OR contact_phone LIKE ? ESCAPE '!' OR contact_email LIKE ? ESCAPE '!'${phoneFilter}) ORDER BY id DESC LIMIT 50`,
    [shopId, pattern, pattern, pattern, ...(phoneQuery ? [`%${digits}%`, `%${alternate}%`] : [])]);
    return rows;
  },
  async insertProfile({ shopId, name, contactPhone, contactEmail, connection }) {
    await connection.query("INSERT INTO customers (shopid,name,contact_phone,contact_email) VALUES (?,?,?,?)", [shopId, name, contactPhone, contactEmail]);
    const [[row]] = await connection.query("SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id");
    return row.id;
  },
});

const buildCustomers = ({ repository = buildSqlCustomersRepository(), runInTransaction = require("../helpers/withTransaction").withTransaction,
  clock = () => new Date(), tokenCodec = buildDeliveryTokenCodec(), places = require("../services/googleDeliveryPlaces").googleDeliveryPlaces } = {}) => {
  const owned = async ({ shopId, customerId, connection }) => {
    validateShop(shopId);
    validateId(customerId);
    const customer = await repository.getCustomer({ shopId, customerId, connection });
    if (!customer) throw missing();
    return customer;
  };
  const address = async scope => {
    validateId(scope.addressId);
    const row = await repository.getAddress(scope);
    if (!row || (scope.personal && Number(row.staff_only) === 1)) throw addressMissing();
    return row;
  };
  const addAddress = async ({ scope, customer, snapshot, lastUsedAt = null, deliveryId = null, staffOnly = false, makeDefault = false }) => {
    const key = postalKey(snapshot);
    const addressSnapshot = isGoogleReference(snapshot) ? toStoredAddress(snapshot, { purpose: "book" }) : snapshot;
    if (!isGoogleReference(addressSnapshot)) normalizeAddress(addressSnapshot);
    const rows = await repository.listAddresses(scope);
    const matches = rows.filter(row => sameBookAddress(row, snapshot, key));
    const existing = matches.find(row => Number(row.staff_only) !== 1) || matches[0];
    let addressId = existing?.id;
    if (existing) {
      if (scope.personal && Number(existing.staff_only) === 1) {
        await repository.publishAddress({ ...scope, addressId, addressSnapshot, postalKey: key });
      }
      if (repository.touchAddress) await repository.touchAddress({ ...scope, addressId, postalKey: key, lastUsedAt, deliveryId });
    } else {
      if (customer.next_address_number >= 4294967295) throw invalid();
      addressId = await repository.insertAddress({ ...scope, labelNumber: customer.next_address_number++, addressSnapshot, postalKey: key, lastUsedAt, deliveryId, staffOnly });
    }
    if (!staffOnly && (makeDefault || customer.default_address_id === null)) customer.default_address_id = addressId;
    await repository.updateCustomerAddresses({ ...scope, nextAddressNumber: customer.next_address_number, defaultAddressId: customer.default_address_id });
    return addressView(await address({ ...scope, addressId }), customer);
  };
  const importDeliveryAddresses = async (scope, customer) => {
    if (Number(customer.delivery_addresses_imported) === 1 || !repository.deliveryAddresses) return;
    const remembered = new Map();
    for (const row of await repository.deliveryAddresses(scope)) {
      const snapshot = snapshotOf(row);
      if (!snapshot) continue;
      const key = postalKey(snapshot) || (isGoogleReference(snapshot) && JSON.stringify([snapshot.placeId, ...addressUnit(snapshot)]));
      if (!key) continue;
      const existing = remembered.get(key);
      if (!existing) remembered.set(key, { snapshot, lastUsedAt: row.last_used_at, deliveryId: row.id, personal: Boolean(row.personal) });
      else if (row.personal && !existing.personal) Object.assign(existing, { snapshot, personal: true });
    }
    for (const { snapshot, lastUsedAt, deliveryId, personal } of remembered.values()) {
      await addAddress({ scope: { ...scope, personal }, customer, snapshot, lastUsedAt, deliveryId, staffOnly: !personal });
    }
    await repository.markDeliveryAddressesImported(scope);
  };
  return {
    createDirectoryProfile({ shopId, name, phone, addressResolutionToken, complement, instructions }) {
      validateShop(shopId);
      const customerName = text(name, 255);
      const customerPhone = text(phone, 255);
      if (!customerName || !customerPhone || (!addressResolutionToken && (complement !== undefined || instructions !== undefined))) throw invalid();
      const snapshot = addressResolutionToken == null ? null : validateAddressResolution(addressResolutionToken, clock(), { tokenCodec, shopId });
      if (snapshot && complement !== undefined) snapshot.complement = text(complement, 255);
      if (snapshot && instructions !== undefined) snapshot.instructions = text(instructions, 1000);
      return runInTransaction(async connection => {
        const result = await repository.resolvePhone({ shopId, phone: customerPhone, name: customerName, connection });
        if (result.status !== "resolved") throw new DomainError(409, "CUSTOMER_PHONE_AMBIGUOUS", "Plusieurs fiches correspondent à ce numéro.");
        const scope = { shopId, customerId: result.customer.id, connection };
        const customer = await owned(scope);
        if (snapshot) await addAddress({ scope, customer, snapshot, staffOnly: true });
        return { id: customer.id, created: result.created };
      });
    },
    async recordDeliveryAddress({ shopId, customerId, snapshot, personal, deliveryId, connection }) {
      const scope = { shopId, customerId, personal, connection };
      const customer = await owned(scope);
      const lastUsedAt = new Date(clock()).toISOString().slice(0, -1).replace("T", " ");
      return addAddress({ scope, customer, snapshot, lastUsedAt, deliveryId, staffOnly: !personal });
    },
    async createProfile({ shopId, name = "", contactPhone = "", contactEmail = "" }) {
      validateShop(shopId);
      const profile = { shopId, name: text(name, 255), contactPhone: text(contactPhone, 255), contactEmail: text(contactEmail, 254) };
      if (!profile.name && !profile.contactPhone && !profile.contactEmail) throw invalid();
      return runInTransaction(async connection => {
        if (profile.contactPhone && repository.resolvePhone) {
          try {
            const result = await repository.resolvePhone({ shopId, phone: profile.contactPhone, name: profile.name,
              email: profile.contactEmail, connection });
            if (result.status === "ambiguous") throw new DomainError(409, "CUSTOMER_PHONE_AMBIGUOUS", "Plusieurs fiches correspondent à ce numéro.");
            return profileView(await owned({ shopId, customerId: result.customer.id, connection }));
          } catch (error) {
            if (!(error instanceof DomainError) || error.code !== "CUSTOMER_PHONE_INVALID") throw error;
          }
        }
        const customerId = await repository.insertProfile({ ...profile, connection });
        return profileView(await owned({ shopId, customerId, connection }));
      });
    },
    async searchProfiles({ shopId, query = "" }) {
      validateShop(shopId);
      return (await repository.searchProfiles({ shopId, query: text(query, 255) })).map(profileView);
    },
    getProfile: ({ shopId, customerId }) => runInTransaction(async connection =>
      profileView(await owned({ shopId, customerId, connection }))),
    listAddresses: ({ shopId, customerId, personal = false }) => runInTransaction(async connection => {
      const scope = { shopId, customerId, connection };
      const customer = await owned(scope);
      await importDeliveryAddresses(scope, customer);
      const unique = [];
      for (const row of await repository.listAddresses(scope)) {
        if (personal && Number(row.staff_only) === 1) continue;
        const snapshot = snapshotOf(row);
        if (!unique.some(saved => sameBookAddress(saved, snapshot, row.postal_key || postalKey(snapshot)))) unique.push(row);
      }
      return unique.map(row => addressView(row, customer));
    }),
    saveAddress: ({ shopId, customerId, personal = false, addressId = null, addressResolutionToken, complement, instructions, makeDefault = false }) => runInTransaction(async connection => {
      const scope = { shopId, customerId, personal, connection };
      const customer = await owned(scope);
      if (typeof makeDefault !== "boolean") throw invalid();
      const current = addressId === null ? null : await address({ ...scope, addressId });
      let snapshot;
      if (addressResolutionToken !== undefined) {
        snapshot = validateAddressResolution(addressResolutionToken, clock(), { tokenCodec, shopId });
      } else if (current) snapshot = addressView(current, customer).addressSnapshot;
      else throw new DomainError(422, "DELIVERY_ADDRESS_INVALID", "Resolve the postal address before saving it");
      // The signed postal/provider/precision snapshot is copied whole. Only these
      // private fields can change without another postal resolution.
      snapshot = { ...snapshot };
      if (complement !== undefined) snapshot.complement = text(complement, 255);
      if (instructions !== undefined) snapshot.instructions = text(instructions, 1000);
      if (!current) return addAddress({ scope, customer, snapshot, makeDefault });
      const key = postalKey(snapshot) || current.postal_key || null;
      const duplicate = (await repository.listAddresses(scope)).some(row => row.id !== addressId && sameBookAddress(row, snapshot, key));
      if (duplicate) throw new DomainError(409, "CUSTOMER_ADDRESS_DUPLICATE", "Cette adresse existe déjà dans le carnet.");
      if (isGoogleReference(snapshot)) snapshot = toStoredAddress(snapshot, { purpose: "book" });
      else normalizeAddress(snapshot);
      await repository.updateAddress({ ...scope, addressId, addressSnapshot: snapshot, postalKey: key });
      if (makeDefault || customer.default_address_id === null) customer.default_address_id = addressId;
      await repository.updateCustomerAddresses({ ...scope, nextAddressNumber: customer.next_address_number, defaultAddressId: customer.default_address_id });
      return addressView(await address({ ...scope, addressId }), customer);
    }),
    deleteAddress: ({ shopId, customerId, addressId, personal = false }) => runInTransaction(async connection => {
      const scope = { shopId, customerId, personal, connection };
      const customer = await owned(scope);
      await address({ ...scope, addressId });
      if (customer.default_address_id === addressId) {
        const remaining = (await repository.listAddresses(scope)).filter(row => row.id !== addressId && Number(row.staff_only) !== 1);
        await repository.updateCustomerAddresses({ ...scope, nextAddressNumber: customer.next_address_number, defaultAddressId: remaining.length ? remaining[0].id : null });
      }
      await repository.deleteAddress({ ...scope, addressId });
      return { id: addressId };
    }),
    getAddress: ({ shopId, customerId, addressId }) => runInTransaction(async connection => {
      const scope = { shopId, customerId, addressId, connection };
      const customer = await owned(scope);
      return addressView(await address(scope), customer);
    }),
    async resolveStoredAddress({ shopId, customerId, addressId, personal = false }) {
      tokenCodec.sign({ kind: "preflight" });
      let addressSnapshot = await runInTransaction(async connection => {
      const scope = { shopId, customerId, personal, connection };
      const customer = await owned(scope);
      return addressView(await address({ ...scope, addressId }), customer).addressSnapshot;
      });
      if (isGoogleReference(addressSnapshot)) {
        const resolved = await places.resolve({ shopId, placeId: addressSnapshot.placeId });
        addressSnapshot = { ...resolved, ...toStoredAddress(addressSnapshot, { purpose: "book" }) };
      }
      const now = clock();
      return { addressSnapshot,
        addressResolutionToken: signAddressResolution({ shopId, addressSnapshot, now, tokenCodec }),
        expiresAt: new Date(new Date(now).getTime() + 900000).toISOString() };
    },
  };
};

module.exports = { buildCustomers, buildSqlCustomersRepository };
