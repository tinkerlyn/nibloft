const identifier = /^[A-Za-z0-9][A-Za-z0-9.+:-]*$/;
const operators = new Set(["(", ")", "AND", "OR", "WITH"]);

export function requiredText(value, field) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${field} is required`);
  return value.trim();
}

export function readPolicy(policy) {
  if (policy.appLicence !== "AGPL-3.0-only") throw new Error("Mobile policy must specify AGPL-3.0-only");
  const { allowed, refused, reviewedExceptions } = policy;
  if (![allowed, refused, reviewedExceptions].every(Array.isArray)) {
    throw new Error("Mobile policy requires allowed, refused and reviewedExceptions arrays");
  }
  const allowedIds = new Set(allowed);
  const refusedIds = new Set(refused);
  for (const id of [...allowedIds, ...refusedIds]) {
    if (!identifier.test(id) || operators.has(id)) throw new Error(`Invalid licence identifier in mobile policy: ${id}`);
    if (allowedIds.has(id) && refusedIds.has(id)) throw new Error(`Mobile policy both allows and refuses ${id}`);
  }
  const exceptions = new Map();
  for (const entry of reviewedExceptions) {
    const name = requiredText(entry.name, "Exception name");
    const version = requiredText(entry.version, "Exception version");
    const licence = requiredText(entry.licence, "Exception licence");
    const reason = requiredText(entry.reason, "Exception reason");
    if (!/^[\w.+:-]+(?: WITH [\w.+:-]+)?$/.test(licence)) throw new Error(`Invalid exception licence: ${licence}`);
    const key = JSON.stringify([name, version, licence]);
    if (exceptions.has(key)) throw new Error(`Duplicate licence exception for ${name}@${version}: ${licence}`);
    exceptions.set(key, reason);
  }
  return { allowedIds, refusedIds, exceptions };
}

// Parse SPDX choices and conjunctions without discarding WITH exceptions or AND obligations.
export function selectLicence(declared, component, policy) {
  const { name, version } = component;
  const label = `${component.kind} ${name}@${version}`;
  if (typeof declared !== "string" || !declared.trim()) throw new Error(`${label}: undeclared licence`);
  const tokens = declared.match(/[^\s()]+|[()]/g);
  let index = 0;
  const invalid = () => new Error(`${label}: unknown licence declaration "${declared}"`);
  function readId() {
    const id = tokens[index++];
    if (!id || !identifier.test(id) || operators.has(id)) throw invalid();
    return id;
  }
  function term() {
    if (tokens[index] === "(") {
      index++;
      const result = alternatives();
      if (tokens[index++] !== ")") throw invalid();
      return result;
    }
    const baseId = readId();
    let exceptionId;
    if (tokens[index] === "WITH") {
      index++;
      exceptionId = readId();
    }
    const licence = exceptionId ? `${baseId} WITH ${exceptionId}` : baseId;
    if (policy.refusedIds.has(baseId) || policy.refusedIds.has(exceptionId)) return { failure: `licence ${licence} is refused by policy` };
    const reason = policy.exceptions.get(JSON.stringify([name, version, licence]));
    if (reason) return { licences: [licence], reviewReasons: [reason] };
    if (policy.allowedIds.has(licence)) return { licences: [licence], reviewReasons: [] };
    return { failure: `unknown licence ${licence} in mobile policy` };
  }
  function conjunction() {
    let result = term();
    while (tokens[index] === "AND") {
      index++;
      const next = term();
      result = result.failure
        ? result
        : next.failure
          ? next
          : {
              licences: [...result.licences, ...next.licences],
              reviewReasons: [...result.reviewReasons, ...next.reviewReasons],
            };
    }
    return result;
  }
  function alternatives() {
    let result = conjunction();
    while (tokens[index] === "OR") {
      index++;
      const next = conjunction();
      if (result.failure && !next.failure) result = next;
    }
    return result;
  }

  const result = alternatives();
  if (index !== tokens.length) throw invalid();
  if (result.failure) throw new Error(`${label}: ${result.failure} (declared: ${declared})`);
  return {
    licence: [...new Set(result.licences)].join(" AND "),
    declaredLicence: declared,
    ...(result.reviewReasons.length ? { reviewReasons: [...new Set(result.reviewReasons)] } : {}),
  };
}
