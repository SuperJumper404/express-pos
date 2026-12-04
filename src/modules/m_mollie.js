const pool = require("../config/dbPool");
const { withTransaction } = require("../helpers/withTransaction");
const DomainError = require("../helpers/domainError");

async function beginAttempt({ shopId, staffId, stateHash }) {
  await pool.execute(
    `INSERT INTO mollie_oauth_attempts (shopid, staff_id, state_hash, expires_at)
     VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE))
     ON DUPLICATE KEY UPDATE staff_id = ?, state_hash = ?,
       expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE), state_used = 0,
       organization_id = NULL, organization_name = NULL, encrypted_tokens = NULL`,
    [shopId, staffId, stateHash, staffId, stateHash],
  );
}

function claimAttempt(stateHash) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT shopid FROM mollie_oauth_attempts
       WHERE state_hash = ? AND state_used = 0 AND expires_at > UTC_TIMESTAMP() FOR UPDATE`,
      [stateHash],
    );
    if (!rows.length) return null;
    await conn.execute("UPDATE mollie_oauth_attempts SET state_used = 1 WHERE state_hash = ?", [stateHash]);
    return rows[0].shopid;
  });
}

async function stageConnection({ shopId, stateHash, organizationId, organizationName, encryptedTokens }) {
  const [result] = await pool.execute(
    `UPDATE mollie_oauth_attempts SET organization_id = ?, organization_name = ?, encrypted_tokens = ?,
       expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE)
     WHERE shopid = ? AND state_hash = ? AND state_used = 1 AND expires_at > UTC_TIMESTAMP()`,
    [organizationId, organizationName, encryptedTokens, shopId, stateHash],
  );
  return result.affectedRows === 1;
}

function beginOnboarding({ shopId, staffId, stateHash }, create) {
  return withTransaction(async (conn) => {
    // Reserve the shop's attempt before creating a link. Concurrent requests reuse the same invitation.
    await conn.execute(
      `INSERT INTO mollie_oauth_attempts (shopid, staff_id, state_hash, expires_at)
       VALUES (?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE state_used = state_used`,
      [shopId, staffId, stateHash],
    );
    const [[attempt]] = await conn.execute(
      `SELECT IF(client_link_expires_at > UTC_TIMESTAMP(), client_link_id, NULL) AS active_client_link,
              (expires_at > UTC_TIMESTAMP() AND organization_id IS NOT NULL) AS pending_confirmation
       FROM mollie_oauth_attempts WHERE shopid = ? FOR UPDATE`,
      [shopId],
    );
    // Confirmation locks the same OAuth attempt before writing this connection.
    const [[connection]] = await conn.execute(
      "SELECT shopid FROM mollie_connections WHERE shopid = ?", [shopId],
    );
    if (connection) {
      throw new DomainError(409, "MOLLIE_ALREADY_CONNECTED", "Un compte Mollie est déjà associé à cet établissement.");
    }
    if (attempt.pending_confirmation) {
      throw new DomainError(409, "MOLLIE_CONFIRMATION_PENDING", "Confirmez d’abord le compte Mollie en attente.");
    }

    const activeClientLink = attempt.active_client_link;
    if (!activeClientLink && !create) {
      throw new DomainError(422, "MOLLIE_OWNER_REQUIRED", "Renseignez le nom légal de l’entreprise et les coordonnées du responsable.");
    }

    const clientLinkId = activeClientLink || await create();
    await conn.execute(
      `UPDATE mollie_oauth_attempts SET staff_id = ?, state_hash = ?,
         expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 60 MINUTE), state_used = 0,
         organization_id = NULL, organization_name = NULL, encrypted_tokens = NULL,
         client_link_id = ?,
         client_link_expires_at = IF(?, client_link_expires_at, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 DAY))
       WHERE shopid = ?`,
      [staffId, stateHash, clientLinkId, Boolean(activeClientLink), shopId],
    );
    return clientLinkId;
  });
}

async function getStatus({ shopId, staffId }) {
  const [rows] = await pool.execute(
    `SELECT c.organization_id, c.organization_name,
       a.state_hash AS pending_id, a.organization_id AS pending_org_id, a.organization_name AS pending_name,
       EXISTS (SELECT 1 FROM mollie_oauth_attempts m
               WHERE m.shopid = s.id AND m.client_link_id IS NOT NULL
                 AND m.client_link_expires_at > UTC_TIMESTAMP()) AS onboarding_started
     FROM shop s LEFT JOIN mollie_connections c ON c.shopid = s.id
     LEFT JOIN mollie_oauth_attempts a ON a.shopid = s.id AND a.staff_id = ?
       AND a.expires_at > UTC_TIMESTAMP() AND a.organization_id IS NOT NULL
     WHERE s.id = ?`,
    [staffId, shopId],
  );
  const row = rows[0] || {};
  return {
    connection: row.organization_id ? { id: row.organization_id, name: row.organization_name } : null,
    onboardingStarted: Boolean(row.onboarding_started),
    pending: row.pending_id ? { id: row.pending_id, organizationId: row.pending_org_id, name: row.pending_name } : null,
  };
}

function confirmConnection({ shopId, staffId, pendingId }) {
  return withTransaction(async (conn) => {
    const [attempts] = await conn.execute(
      `SELECT organization_id, organization_name, encrypted_tokens FROM mollie_oauth_attempts
       WHERE shopid = ? AND staff_id = ? AND state_hash = ? AND encrypted_tokens IS NOT NULL
         AND expires_at > UTC_TIMESTAMP() FOR UPDATE`,
      [shopId, staffId, pendingId],
    );
    if (!attempts.length) return "expired";
    const attempted = attempts[0];
    const [current] = await conn.execute(
      "SELECT organization_id FROM mollie_connections WHERE shopid = ? FOR UPDATE", [shopId],
    );
    if (current.length && current[0].organization_id !== attempted.organization_id) {
      return "different_organization";
    }
    await conn.execute(
      `INSERT INTO mollie_connections (shopid, organization_id, organization_name, encrypted_tokens)
       VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE organization_name = ?, encrypted_tokens = ?,
       connected_at = CURRENT_TIMESTAMP`,
      [shopId, attempted.organization_id, attempted.organization_name, attempted.encrypted_tokens,
        attempted.organization_name, attempted.encrypted_tokens],
    );
    await conn.execute("DELETE FROM mollie_oauth_attempts WHERE shopid = ? AND state_hash = ?", [shopId, pendingId]);
    return "connected";
  });
}

module.exports = { beginAttempt, beginOnboarding, claimAttempt, stageConnection, getStatus, confirmConnection };
