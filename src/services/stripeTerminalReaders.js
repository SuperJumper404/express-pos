const { isStaffAccess } = require("../helpers/staffAccess");

const ERRORS = {
  TERMINAL_INVALID_INPUT: [422, "Parametres du terminal invalides."],
  TERMINAL_FORBIDDEN: [403, "Acces au terminal refuse."],
  TERMINAL_INVALID_ASSIGNEE: [422, "L'affectation doit cibler un employe actif ou une borne active du restaurant."],
  TERMINAL_ASSIGNMENT_CONFLICT: [409, "Cette affectation de terminal est deja utilisee."],
  TERMINAL_READER_NOT_FOUND: [404, "Terminal introuvable."],
  TERMINAL_READER_INACTIVE: [409, "Ce terminal est desactive."],
  TERMINAL_STRIPE_ERROR: [502, "Le service de terminaux Stripe est indisponible. Veuillez reessayer."],
  TERMINAL_CLEANUP_FAILED: [502, "Verification du terminal necessaire avant une nouvelle tentative."],
  TERMINAL_REGISTRATION_BUSY: [409, "Une connexion de terminal est deja en cours. Veuillez reessayer."],
  TERMINAL_INTERNAL_ERROR: [500, "Impossible de gerer le terminal."],
};

class TerminalReaderError extends Error {
  constructor(code) {
    super(ERRORS[code][1]);
    this.code = code;
    this.statusCode = ERRORS[code][0];
  }
}

const fail = (code) => { throw new TerminalReaderError(code); };
const positiveId = (value) => {
  if (!((typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0)) {
    fail("TERMINAL_INVALID_INPUT");
  }
  return Number(value);
};
const requiredText = (value, maxLength) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    fail("TERMINAL_INVALID_INPUT");
  }
  return value.trim();
};
const normalizeAddress = (address) => {
  if (!address || typeof address !== "object" || Array.isArray(address) || address.country !== "FR") {
    fail("TERMINAL_INVALID_INPUT");
  }
  const result = {
    line1: requiredText(address.line1, 255),
    postalCode: requiredText(address.postalCode, 5),
    city: requiredText(address.city, 128),
    country: "FR",
  };
  if (!/^\d{5}$/.test(result.postalCode)) fail("TERMINAL_INVALID_INPUT");
  return result;
};
const stripeAddress = (address) => ({
  line1: address.line1, postal_code: address.postalCode, city: address.city, country: address.country,
});
const readerStatus = (status) => status === "online" ? "online" : "offline";
const readerDto = (reader) => ({
  id: reader.id,
  label: reader.label,
  ...(reader.provider === "mollie" && { provider: "mollie", providerTerminalId: reader.mollie_terminal_id }),
  serialNumber: reader.serial_number || null,
  deviceType: reader.device_type || null,
  status: readerStatus(reader.status),
  assignedUserId: reader.assigned_user_id == null ? null : reader.assigned_user_id,
  assignedServicePointId: reader.assigned_service_point_id == null ? null : reader.assigned_service_point_id,
  isActive: Number(reader.is_active) === 1,
});
const activeStaff = (user, shopId, userId) => user
  && Number(user.shopid) === shopId && Number(user.id) === userId
  && user.access != null && isStaffAccess(user.access) && Number(user.status) === 1;
const activeKiosk = (point, shopId, servicePointId) => point
  && Number(point.shopid) === shopId && Number(point.id) === servicePointId
  && point.type === "kiosk" && Number(point.is_active) === 1;

const assignmentTarget = (input = {}) => {
  const hasUser = input.assignedUserId != null;
  const hasServicePoint = input.assignedServicePointId != null;
  if (hasUser === hasServicePoint) fail("TERMINAL_INVALID_INPUT");
  return hasUser
    ? { assignedUserId: positiveId(input.assignedUserId), assignedServicePointId: null }
    : { assignedUserId: null, assignedServicePointId: positiveId(input.assignedServicePointId) };
};

const buildStripeTerminalReaderService = ({ stripe, terminalStore, staffStore }) => {
  // Only application-owned errors leave this boundary; never retain a raw error as cause.
  const safe = (operation) => async (input) => {
    try {
      return await operation(input);
    } catch (error) {
      if (error instanceof TerminalReaderError) throw error;
      if (error && error.code === "TERMINAL_REGISTRATION_BUSY") fail("TERMINAL_REGISTRATION_BUSY");
      fail(error && error.code === "ER_DUP_ENTRY"
        ? "TERMINAL_ASSIGNMENT_CONFLICT" : "TERMINAL_INTERNAL_ERROR");
    }
  };
  const stripeCall = async (operation) => {
    try {
      return await operation();
    } catch (error) {
      fail("TERMINAL_STRIPE_ERROR");
    }
  };
  const compensate = async (operation) => {
    try {
      await operation();
    } catch (error) {
      fail("TERMINAL_CLEANUP_FAILED");
    }
  };
  const deleteCreated = (remove, id) => compensate(async () => {
    let deleted;
    try {
      deleted = await remove();
    } catch (error) {
      if (error && error.statusCode === 404 && error.code === "resource_missing") return;
      throw error;
    }
    if (!deleted || deleted.deleted !== true || deleted.id !== id) fail("TERMINAL_CLEANUP_FAILED");
  });
  const requireInsert = (result) => {
    if (!result || result.affectedRows !== 1 || !Number.isSafeInteger(result.insertId) || result.insertId <= 0) {
      fail("TERMINAL_INTERNAL_ERROR");
    }
    return result;
  };
  const requireAdmin = async (input, users = staffStore) => {
    const shopId = positiveId(input.shopId);
    const id = positiveId(input.actorUserId);
    const user = await users.findUserByIdAndShop({ id, shopId });
    if (!activeStaff(user, shopId, id) || Number(user.access) !== 0) fail("TERMINAL_FORBIDDEN");
    return shopId;
  };
  const requireAssignee = async (shopId, userId, readerId = null, store = terminalStore, users = staffStore) => {
    const user = await users.findUserByIdAndShop({ id: userId, shopId });
    if (!activeStaff(user, shopId, userId)) fail("TERMINAL_INVALID_ASSIGNEE");
    const assigned = await store.findAssignedReader({ shopId, userId });
    if (assigned && Number(assigned.id) !== readerId) fail("TERMINAL_ASSIGNMENT_CONFLICT");
  };
  const requireKioskAssignee = async (shopId, servicePointId, readerId = null, store = terminalStore, users = staffStore) => {
    if (typeof users.findServicePointByIdAndShop !== "function"
      || typeof store.findAssignedReaderByServicePoint !== "function") {
      fail("TERMINAL_INTERNAL_ERROR");
    }
    const servicePoint = await users.findServicePointByIdAndShop({ id: servicePointId, shopId });
    if (!activeKiosk(servicePoint, shopId, servicePointId)) fail("TERMINAL_INVALID_ASSIGNEE");
    const assigned = await store.findAssignedReaderByServicePoint({ shopId, servicePointId });
    if (assigned && Number(assigned.id) !== readerId) fail("TERMINAL_ASSIGNMENT_CONFLICT");
  };
  const requireAssignment = (shopId, assignment, readerId = null, store = terminalStore, users = staffStore) =>
    assignment.assignedUserId == null
      ? requireKioskAssignee(shopId, assignment.assignedServicePointId, readerId, store, users)
      : requireAssignee(shopId, assignment.assignedUserId, readerId, store, users);
  const requireReader = async (shopId, readerId, store = terminalStore) => {
    const reader = await store.findReader({ shopId, readerId });
    if (!reader || Number(reader.shopid) !== shopId) fail("TERMINAL_READER_NOT_FOUND");
    return reader;
  };
  const readDto = async (shopId, readerId, store = terminalStore) => readerDto(await requireReader(shopId, readerId, store));

  const listReaders = safe(async (input) => {
    const shopId = await requireAdmin(input);
    return (await terminalStore.listReaders({ shopId })).map(readerDto);
  });

  const registerReader = safe(async (input) => {
    const shopId = await requireAdmin(input);
    const registrationCode = requiredText(input.registrationCode, 500);
    const label = requiredText(input.label, 255);
    const assignment = assignmentTarget(input);
    const suppliedAddress = input.address === undefined ? null : normalizeAddress(input.address);
    return terminalStore.withRegistrationLock({ shopId }, async ({ terminalStore: store, staffStore: users }) => {
      await requireAdmin(input, users);
      let location = await store.findLocation({ shopId });
      const address = suppliedAddress || (location ? null : normalizeAddress(input.address));
      await requireAssignment(shopId, assignment, null, store, users);

      if (!location) {
        const displayName = `Restaurant ${shopId}`;
        const created = await stripeCall(() => stripe.terminal.locations.create({
          display_name: displayName, address: stripeAddress(address),
        }));
        try {
          const saved = requireInsert(await store.createLocation({ shopId, stripeLocationId: created.id, displayName, address }));
          location = { id: saved.insertId, stripe_location_id: created.id };
        } catch (error) {
          await deleteCreated(() => stripe.terminal.locations.del(created.id), created.id);
          throw error;
        }
      } else if (address && (location.address_line1 !== address.line1
        || location.postal_code !== address.postalCode || location.city !== address.city
        || location.country !== address.country)) {
        const previousAddress = {
          line1: location.address_line1, postal_code: location.postal_code,
          city: location.city, country: location.country,
        };
        await stripeCall(() => stripe.terminal.locations.update(location.stripe_location_id, {
          address: stripeAddress(address),
        }));
        try {
          const updated = await store.updateLocation({
            shopId, stripeLocationId: location.stripe_location_id, displayName: location.display_name, address,
          });
          if (!updated || updated.affectedRows !== 1) fail("TERMINAL_INTERNAL_ERROR");
        } catch (error) {
          await compensate(() => stripe.terminal.locations.update(location.stripe_location_id, { address: previousAddress }));
          throw error;
        }
      }

      const registered = await stripeCall(() => stripe.terminal.readers.create({
        registration_code: registrationCode, label, location: location.stripe_location_id,
      }));
      let saved;
      try {
        saved = requireInsert(await store.createReader({
          shopId, locationId: location.id, stripeReaderId: registered.id,
          serialNumber: registered.serial_number, deviceType: registered.device_type,
          label, status: readerStatus(registered.status), ...assignment,
        }));
      } catch (error) {
        await deleteCreated(() => stripe.terminal.readers.del(registered.id), registered.id);
        throw error;
      }
      return readDto(shopId, saved.insertId, store);
    });
  });

  const assignReader = safe(async (input) => {
    const shopId = await requireAdmin(input);
    const readerId = positiveId(input.readerId);
    const assignment = assignmentTarget(input);
    const reader = await requireReader(shopId, readerId);
    if (Number(reader.is_active) !== 1) fail("TERMINAL_READER_INACTIVE");
    await requireAssignment(shopId, assignment, readerId);
    await terminalStore.updateReader({ shopId, readerId, ...assignment });
    return readDto(shopId, readerId);
  });

  const setReaderActive = safe(async (input) => {
    const shopId = await requireAdmin(input);
    const readerId = positiveId(input.readerId);
    if (typeof input.isActive !== "boolean") fail("TERMINAL_INVALID_INPUT");
    const reader = await requireReader(shopId, readerId);
    if (input.isActive && reader.assigned_user_id != null) {
      await requireAssignee(shopId, positiveId(reader.assigned_user_id), readerId);
    }
    if (input.isActive && reader.assigned_service_point_id != null) {
      await requireKioskAssignee(shopId, positiveId(reader.assigned_service_point_id), readerId);
    }
    await terminalStore.updateReader({ shopId, readerId, isActive: input.isActive ? 1 : 0 });
    return readDto(shopId, readerId);
  });

  const refreshReaders = safe(async (input) => {
    const shopId = await requireAdmin(input);
    const readers = await terminalStore.listReaders({ shopId });
    for (const reader of readers) {
      const remote = await stripeCall(() => stripe.terminal.readers.retrieve(reader.stripe_reader_id));
      await terminalStore.updateReader({ shopId, readerId: reader.id, status: readerStatus(remote.status) });
    }
    return (await terminalStore.listReaders({ shopId })).map(readerDto);
  });

  const getCurrentReader = safe(async (input) => {
    const shopId = positiveId(input.shopId);
    const userId = positiveId(input.userId);
    const user = await staffStore.findUserByIdAndShop({ id: userId, shopId });
    if (!activeStaff(user, shopId, userId)) fail("TERMINAL_FORBIDDEN");
    const reader = await terminalStore.findAssignedReader({ shopId, userId });
    if (!reader || Number(reader.shopid) !== shopId || Number(reader.is_active) !== 1
      || Number(reader.assigned_user_id) !== userId) return null;
    const result = readerDto(reader);
    const payment = await terminalStore.findActivePaymentForReader({ shopId, readerId: reader.id });
    if (payment && Number(payment.shopid) === shopId && Number(payment.cashier_user_id) === userId
      && Number(payment.terminal_reader_id) === Number(reader.id) && ["creating", "processing"].includes(payment.status)) {
      result.activePayment = { ...(payment.provider === "mollie" && { provider: "mollie" }), id: payment.id, paymentKind: payment.payment_kind || "order",
        status: payment.status, amountCents: payment.amount_cents, currency: payment.currency };
    }
    return result;
  });

  return { listReaders, registerReader, assignReader, setReaderActive, refreshReaders, getCurrentReader };
};

module.exports = { buildStripeTerminalReaderService, TerminalReaderError };
