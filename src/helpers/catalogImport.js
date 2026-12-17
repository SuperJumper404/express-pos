const { createHash } = require("node:crypto");
const DomainError = require("./domainError");

const VARIANT_STEP_REF = "@variants";
const MAX_PRICE_CENTS = 9999999999;
const MAX_PRODUCTS = 500;
const MAX_STEPS = 30;
const MAX_CHOICES = 100;
const refPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

const invalid = (message) => { throw new DomainError(422, "CATALOG_IMPORT_INVALID", message); };
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const requireObject = (value, label) => {
  if (!isObject(value)) invalid(`${label} doit être un objet.`);
  return value;
};
const string = (value, label, max) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) invalid(`${label} est invalide.`);
  return value.trim().normalize("NFC");
};
const reference = (value, label) => {
  if (typeof value !== "string" || !refPattern.test(value)) invalid(`Référence invalide pour ${label}.`);
  return value;
};
const price = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PRICE_CENTS) invalid(`Prix en centimes invalide pour ${label}.`);
  return value;
};
const imagePath = (value, label) => {
  if (value === undefined || value === null) return undefined;
  const path = string(value, `Image de ${label}`, 512);
  if (path.includes("\\") || path.includes(":") || path.split("/").some(part => !part || part === "." || part === "..")) {
    invalid(`Chemin d’image invalide pour ${label}.`);
  }
  return path;
};
const normalizeList = (value, label, max, mapper) => {
  if (!Array.isArray(value) || value.length > max) invalid(`${label} doit contenir au maximum ${max} entrées.`);
  const refs = new Set();
  return value.map((item, index) => {
    const row = mapper(requireObject(item, `${label}, entrée ${index + 1}`));
    if (refs.has(row.ref)) invalid(`Référence en double dans ${label} : ${row.ref}.`);
    refs.add(row.ref);
    return row;
  });
};

const normalizeCatalogImport = (input) => {
  requireObject(input, "Le catalogue");
  if (input.schemaVersion !== 1 || input.currency !== "EUR") {
    invalid("Choisissez la version 1 du catalogue avec des prix en euros.");
  }
  const categories = normalizeList(input.categories ?? [], "Catégories", MAX_PRODUCTS, (item) => ({
    ref: reference(item.ref, "une catégorie"),
    name: string(item.name, "Nom de catégorie", 255),
    image: imagePath(item.image, item.name),
  }));
  const products = normalizeList(input.products, "Produits", MAX_PRODUCTS, (item) => {
    const name = string(item.name, "Nom de produit", 255);
    const variants = normalizeList(item.variants ?? [], `Tailles de ${name}`, MAX_CHOICES, (variant) => ({
      ref: reference(variant.ref, name),
      name: string(variant.name, `Nom de taille de ${name}`, 255),
      priceCents: price(variant.priceCents, name),
      image: imagePath(variant.image, variant.name),
    }));
    const options = normalizeList(item.options ?? [], `Étapes de ${name}`, MAX_STEPS, (step) => {
      const stepName = string(step.name, `Nom d’étape de ${name}`, 255);
      const minChoices = step.minChoices ?? 0;
      const maxChoices = step.maxChoices ?? 1;
      if (!Number.isInteger(minChoices) || !Number.isInteger(maxChoices)
        || minChoices < 0 || maxChoices < 1 || maxChoices < minChoices || maxChoices > MAX_CHOICES) {
        invalid(`Règles de sélection invalides pour ${name} · ${stepName}.`);
      }
      return {
        ref: reference(step.ref, stepName),
        name: stepName,
        minChoices,
        maxChoices,
        choices: normalizeList(step.choices, `Choix de ${name} · ${stepName}`, MAX_CHOICES, (choice) => ({
          ref: reference(choice.ref, stepName),
          name: string(choice.name, `Nom de choix de ${stepName}`, 255),
          productRef: choice.productRef === undefined ? undefined : reference(choice.productRef, stepName),
          extraPriceCents: choice.extraPriceCents === undefined
            ? undefined
            : price(choice.extraPriceCents, stepName),
          image: imagePath(choice.image, stepName),
        })),
      };
    });
    if (variants.length && options.some((step) => step.name === "Taille")) {
      invalid(`Déclarez les tailles de ${name} uniquement dans « variants ».`);
    }
    return {
      ref: reference(item.ref, name),
      name,
      categoryRef: reference(item.categoryRef, name),
      description: item.description == null || item.description === "" ? null : string(item.description, `Description de ${name}`, 512),
      variants,
      options,
      image: imagePath(item.image, name),
    };
  });
  if (!products.length && !categories.some(category => category.image)) {
    invalid("Le fichier ne contient aucun produit ni aucune photo de catégorie.");
  }
  const notes = Array.isArray(input.review) ? input.review.slice(0, 100)
    .filter((note) => isObject(note) && typeof note.section === "string" && typeof note.note === "string")
    .map(({ section, note }) => ({ section: section.slice(0, 255), note: note.slice(0, 2000) })) : [];
  return { categories, products, notes };
};

const exactName = (left, right) => left?.trim().normalize("NFC") === right?.trim().normalize("NFC");
const variantNameKey = (name) => name?.trim().normalize("NFC").toLowerCase();
const latestPosition = (items) => items.reduce((largest, item) => Math.max(largest, item.position ?? -1), -1);
const matchChoices = (step, ref, predicate) => {
  const attached = step?.choices ?? [];
  const templates = step?.templateChoices ?? [];
  const referenced = [...attached, ...templates].filter((choice) => choice.ref === ref);
  if (referenced.length) return referenced;
  const matched = attached.filter(predicate);
  return matched.length ? matched : templates.filter(predicate);
};
const sameTarget = (left, right) => left.id == null || right.id == null ? left.ref === right.ref : left.id === right.id;

const optionChoiceIdentity = (choice) => JSON.stringify(
  choice.linkedProductId != null ? ["product_id", choice.linkedProductId]
    : choice.linkedProductRef ? ["product_ref", choice.linkedProductRef]
      : ["simple", choice.name.trim().normalize("NFC")],
);

const optionSignature = (name, choices) => {
  const identities = new Set(choices.map(optionChoiceIdentity));
  if (!identities.size || identities.size !== choices.length) return null;
  return JSON.stringify([name.trim().normalize("NFC"), [...identities].sort()]);
};

const existingOptionGroups = (products) => {
  const groups = new Map();
  for (const product of products) {
    for (const step of product.steps ?? []) {
      if (!step.canShareOptions) continue;
      const signature = optionSignature(step.name, step.choices);
      if (!signature) continue;
      const options = groups.get(signature) ?? [];
      if (!options.some((group) => group.id === step.templateId)) {
        options.push({
          id: step.templateId,
          choices: new Map(step.choices.map((choice) => [optionChoiceIdentity(choice), choice.templateId])),
        });
        groups.set(signature, options);
      }
    }
  }
  for (const groupsForSignature of groups.values()) groupsForSignature.sort((first, second) => first.id - second.id);
  return groups;
};

const shareOptionStep = ({ step, current, groups, usedGroups, existingTemplates }) => {
  if (current && !current.canShareOptions) return;
  const claimed = new Set(step.choices.map((choice) => choice.id));
  const choices = [...step.choices, ...(current?.choices ?? []).filter((choice) => !claimed.has(choice.id))
    .map((choice) => ({ ...choice, previousExtraPriceCents: choice.extraPriceCents }))];
  const signature = optionSignature(step.name, choices);
  if (!signature) return;
  const grouped = groups.get(signature) ?? [];
  let destination = grouped.find((group) => !usedGroups.has(group)
    && (group.id === current?.templateId || !existingTemplates.has(group.id)));
  if (current && destination?.id === current.templateId) return;
  const reused = Boolean(destination);
  if (!destination) {
    destination = { id: null, choices: new Map() };
    grouped.push(destination);
    groups.set(signature, grouped);
  }
  usedGroups.add(destination);
  step.sharedOption = destination;
  if (current) step.choices = choices;
  return { reused };
};

const planCatalogImport = ({ catalog: rawCatalog, snapshot, resolutions = {} }) => {
  const catalog = normalizeCatalogImport(rawCatalog);
  requireObject(resolutions, "Les correspondances");
  const operations = { categories: [], products: [] };
  const issues = [];
  const changes = [];
  const imageTargets = [];
  const notes = [...catalog.notes];
  const optionGroups = existingOptionGroups(snapshot.products);
  const issue = (key, message, candidates) => issues.push({ key, message, ...(candidates ? { candidates } : {}) });
  const create = (key, label, after) => changes.push({ key, label, action: "create", ...(after === undefined ? {} : { after }) });
  const updatePrice = (key, label, before, after) => {
    if (before !== after) changes.push({ key, label, action: "update", before, after });
  };
  const imageTarget = (key, label, kind, existing, sourcePath) => {
    imageTargets.push({
      key, label, kind,
      ...(existing?.id == null ? {} : { targetId: existing.id }),
      ...(existing?.image ? { existingImage: existing.image, existingImageKind: existing.imageKind ?? kind } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    });
  };
  const resolve = (key, label, candidates) => {
    const selected = Object.hasOwn(resolutions, key) ? Number(resolutions[key]) : null;
    if (selected !== null) {
      const match = candidates.find(({ id }) => id === selected);
      if (match) return match;
      issue(key, `La correspondance de « ${label} » a changé. Vérifiez la sélection.`,
        candidates.length ? candidates.map(({ id, name }) => ({ id, label: `${name} (n°${id})` })) : undefined);
      return undefined;
    }
    if (candidates.length <= 1) return candidates[0] ?? null;
    issue(key, `Plusieurs correspondances pour « ${label} ».`,
      candidates.map(({ id, name }) => ({ id, label: `${name} (n°${id})` })));
    return undefined;
  };
  const byRef = new Map(catalog.categories.map((row) => [row.ref, row]));
  const knownCategories = new Map();
  const claimedCategories = new Set();
  const categoryRefs = new Set(catalog.products.map((item) => item.categoryRef));
  for (const category of catalog.categories) {
    if (category.image) categoryRefs.add(category.ref);
  }
  for (const ref of categoryRefs) {
    const source = byRef.get(ref);
    const key = `category:${ref}`;
    const savedByRef = snapshot.categories.find((row) => row.ref === ref);
    const name = source?.name ?? savedByRef?.name;
    if (!name) {
      issue(key, `Catégorie inconnue « ${ref} ». Déclarez son nom dans le JSON.`);
      continue;
    }
    const candidates = savedByRef ? [savedByRef] : snapshot.categories.filter((row) => exactName(row.name, name));
    const old = resolve(key, name, candidates);
    if (old === undefined) continue;
    const claim = old ? `id:${old.id}` : `name:${name}`;
    if (claimedCategories.has(claim)) {
      issue(key, `Plusieurs références de catégorie correspondent à « ${name} ».`);
      continue;
    }
    claimedCategories.add(claim);
    knownCategories.set(ref, { ref, id: old?.id ?? null, name: old?.name ?? name });
    operations.categories.push({ ref, name, id: old?.id ?? null, ...(old ? { currentRef: old.ref } : {}) });
    imageTarget(key, `Catégorie · ${old?.name ?? name}`, "category", old, source?.image);
    if (!old) create(key, `Catégorie · ${name}`);
  }
  const categoryNames = new Map(snapshot.categories.map(({ id, name }) => [id, name]));
  const categoryName = (id) => categoryNames.get(id) ?? "Sans catégorie";
  const claimedProducts = new Set();
  const matchProduct = (item, key, category, savedByRef) => {
    if (savedByRef) return resolve(key, item.name, [savedByRef]);
    const namesakes = snapshot.products.filter((row) => !row.archived && exactName(item.name, row.name));
    const legacy = namesakes.filter((row) => !row.ref);
    const local = legacy.filter((row) => category.id !== null && row.categoryId === category.id);
    if (local.length) return resolve(key, item.name, local);

    // Unrelated products often have the same name across categories.
    // Only the operator can identify an unreferenced product outside the destination.
    if (!legacy.length) {
      // Keep the existing conflict guard if the only local namesake has a different reference.
      return resolve(key, item.name, namesakes.filter((row) => row.categoryId === category.id));
    }
    const selected = resolutions[key];
    if (selected === 0 && item.variants.length) return null;
    const eligible = legacy.filter(({ id }) => !claimedProducts.has(`id:${id}`));
    const match = eligible.find(({ id }) => id === selected);
    if (match) return match;
    const options = eligible.map(({ id, name, categoryId }) => ({
      id, label: `${name} · ${categoryName(categoryId)} (n°${id})`,
    }));
    if (item.variants.length) options.push({ id: 0, label: "Créer une fiche distincte" });
    const message = eligible.length
      ? `Quelle fiche associer à « ${item.name} » dans « ${category.name} » ?`
      : `Les fiches « ${item.name} » sont déjà associées. Vérifiez vos choix pour « ${category.name} ».`;
    issue(key, message, options);
    return undefined;
  };
  const planned = new Map();
  for (const item of catalog.products) {
    const category = knownCategories.get(item.categoryRef);
    if (!category) continue;
    const key = `product:${item.ref}`;
    const savedByRef = snapshot.products.find((row) => row.ref === item.ref);
    if (savedByRef?.archived) {
      issue(key, `Le produit « ${savedByRef.name} » est archivé dans le shop.`);
      continue;
    }
    const old = matchProduct(item, key, category, savedByRef);
    if (old === undefined) continue;
    if (old?.saleUnit === "kg") {
      issue(key, `Modifiez le produit au poids « ${old.name} » depuis sa fiche produit.`);
      continue;
    }
    if (old?.ref && old.ref !== item.ref) {
      issue(key, `« ${old.name} » utilise déjà la référence « ${old.ref} ».`);
      continue;
    }
    const claim = old ? `id:${old.id}` : `name:${category.ref}:${item.name}`;
    if (claimedProducts.has(claim)) {
      issue(key, `Plusieurs fiches du fichier correspondent à « ${item.name} ».`);
      continue;
    }
    claimedProducts.add(claim);
    if (!old && !item.variants.length) {
      issue(key, `Indiquez le prix d’au moins une taille pour « ${item.name} ».`);
      continue;
    }
    if (!old) create(key, `Produit · ${item.name}`);
    else {
      const label = `Produit · ${old.name} (n°${old.id})`;
      if (category.id === null || old.categoryId !== category.id) {
        changes.push({ key, label, action: "move", before: categoryName(old.categoryId), after: category.name });
      } else changes.push({ key, label, action: "match" });
    }
    imageTarget(key, old?.name ?? item.name, "product", old, item.image);
    planned.set(item.ref, { item, old });
  }
  const linkedProducts = new Map(snapshot.products.filter((row) => row.ref && !row.archived).map((row) => [row.ref, row]));
  for (const [ref, { old }] of planned) linkedProducts.set(ref, { ref, id: old?.id ?? null });

  for (const { item, old } of planned.values()) {
    const productWrite = {
      id: old?.id ?? null,
      ref: item.ref,
      name: item.name,
      categoryRef: item.categoryRef,
      description: item.description,
      basePriceCents: old?.basePriceCents ?? null,
      previousBasePriceCents: old?.basePriceCents ?? null,
      steps: [],
    };
    operations.products.push(productWrite);
    const currentSteps = old?.steps ?? [];
    const existingTemplates = new Set(currentSteps.map((step) => step.templateId));
    const usedOptionGroups = new Set();
    let stepPosition = latestPosition(currentSteps) + 1;
    const claimedStepIds = new Set();

    const sizeCandidates = currentSteps.filter((step) => step.ref === VARIANT_STEP_REF);
    const oldSize = item.variants.length ? resolve(`step:${item.ref}:${VARIANT_STEP_REF}`, `${item.name} · Taille`,
      sizeCandidates.length ? sizeCandidates : currentSteps.filter((step) => !step.ref && exactName(step.name, "Taille")
        && step.minChoices === 1 && step.maxChoices === 1 && step.choices.every((choice) => choice.choiceType === "simple"))) : null;

    if (item.variants.length && oldSize !== undefined) {
      if (!oldSize && item.variants.length === 1 && item.variants[0].ref === "standard") {
        const [variant] = item.variants;
        productWrite.basePriceCents = variant.priceCents;
        const key = `price:${item.ref}:standard`;
        const label = `${item.name} · ${variant.name}`;
        if (old) updatePrice(key, label, old.basePriceCents, variant.priceCents);
        else create(key, label, variant.priceCents);
      } else {
        const sizeKey = `step:${item.ref}:${VARIANT_STEP_REF}`;
        if (oldSize) claimedStepIds.add(oldSize.id);
        else create(sizeKey, `${item.name} · Taille`);
        const sizeWrite = {
          id: oldSize?.id ?? null, templateId: oldSize?.templateId ?? null, ref: VARIANT_STEP_REF,
          name: "Taille", position: oldSize?.position ?? stepPosition++,
          minChoices: 1, maxChoices: 1, choices: [],
        };
        productWrite.steps.push(sizeWrite);
        const currentChoices = oldSize?.choices ?? [];
        const claimed = new Set();
        let choicePosition = latestPosition(currentChoices) + 1;
        const desired = item.variants.map((variant) => {
          const key = `price:${item.ref}:${variant.ref}`;
          const label = `${item.name} · ${variant.name}`;
          const current = resolve(key, label, matchChoices(oldSize, variant.ref,
            (choice) => choice.choiceType === "simple" && variantNameKey(choice.name) === variantNameKey(variant.name)));
          if (current === undefined) return null;
          if (current && claimed.has(current.templateId)) {
            issue(key, `Plusieurs variantes correspondent à « ${label} ».`);
            return null;
          }
          if (current) claimed.add(current.templateId);
          const alreadyAssigned = current && !current.unassigned;
          const before = alreadyAssigned ? old.basePriceCents + current.extraPriceCents : null;
          if (before === null) create(key, label, variant.priceCents);
          else updatePrice(key, label, before, variant.priceCents);
          const imageKey = `choice:${item.ref}:${VARIANT_STEP_REF}:${variant.ref}`;
          imageTarget(imageKey, label, "choice", current, variant.image);
          return {
            id: alreadyAssigned ? current.id : null, templateId: current?.templateId ?? null, ref: current?.ref ?? variant.ref,
            name: current?.name ?? variant.name, position: alreadyAssigned ? current.position : choicePosition++,
            total: variant.priceCents, previousExtraPriceCents: current?.extraPriceCents ?? null, imageKey,
          };
        }).filter(Boolean);
        for (const current of currentChoices.filter(({ templateId }) => !claimed.has(templateId))) {
          desired.push({
            id: current.id, templateId: current.templateId, ref: current.ref, name: current.name,
            position: current.position, total: old.basePriceCents + current.extraPriceCents,
            previousExtraPriceCents: current.extraPriceCents,
          });
        }
        if (desired.length) productWrite.basePriceCents = Math.min(...desired.map(({ total }) => total));
        sizeWrite.choices = desired.map(({ total, ...entry }) => ({
          ...entry, extraPriceCents: total - productWrite.basePriceCents,
        }));
        const shared = snapshot.sharedVariants;
        const alreadyHasSharedStep = shared && currentSteps.some((step) => step.templateId === shared.id);
        const merge = oldSize?.canShareVariants && !alreadyHasSharedStep && currentChoices.length > 0
          && new Set(currentChoices.map((choice) => variantNameKey(choice.name))).size === currentChoices.length;
        sizeWrite.shareVariants = !oldSize || oldSize.sharedVariants || Boolean(merge);
        if (sizeWrite.shareVariants) {
          const added = sizeWrite.choices.filter((choice) => merge || choice.templateId === null);
          const names = sizeWrite.choices.map((choice) => variantNameKey(choice.name));
          if (added.length && names.length !== new Set(names).size) {
            issue(sizeKey, `Plusieurs tailles portent le même nom pour « ${item.name} ».`);
          }
          if (!oldSize && alreadyHasSharedStep) {
            issue(sizeKey, `Vérifiez l’étape Taille déjà associée à « ${item.name} ».`);
          }
          if (shared && (!oldSize || merge) && !shared.active) {
            issue(sizeKey, "L’étape Taille partagée est désactivée. Réactivez-la avant d’ajouter ces tailles.");
          }
          for (const choice of added) {
            const matches = shared?.choices.filter((saved) => variantNameKey(saved.name) === variantNameKey(choice.name)) ?? [];
            if (matches.length > 1 || (matches.length === 1 && !matches[0].active)) {
              issue(`price:${item.ref}:${choice.ref}`, `Vérifiez le choix « ${choice.name} » dans l’étape Taille partagée.`);
            }
          }
        }
        if (merge) changes.push({ key: sizeKey, label: `${item.name} · Réutiliser l’étape Taille partagée`, action: "update" });
        if (oldSize?.ref === VARIANT_STEP_REF && !sizeWrite.shareVariants) {
          notes.push({ section: item.name, note: "L’étape Taille existante reste associée à ce produit." });
        }
      }
    }

    for (const step of item.options) {
      const label = `${item.name} · ${step.name}`;
      const stepKey = `step:${item.ref}:${step.ref}`;
      const byStepRef = currentSteps.filter((saved) => saved.ref === step.ref);
      const current = resolve(stepKey, label, byStepRef.length ? byStepRef
        : currentSteps.filter((saved) => exactName(step.name, saved.name)));
      if (current === undefined) continue;
      if (current?.ref === VARIANT_STEP_REF) {
        issue(stepKey, `Déclarez les tailles de ${item.name} dans « variants ».`);
        continue;
      }
      if (current && claimedStepIds.has(current.id)) {
        issue(stepKey, `Plusieurs étapes correspondent à « ${label} ».`);
        continue;
      }
      if (current) claimedStepIds.add(current.id);
      if (!current) create(stepKey, label);
      const stepWrite = {
        id: current?.id ?? null, templateId: current?.templateId ?? null,
        ref: current?.ref ?? step.ref, name: step.name, position: current?.position ?? stepPosition++,
        minChoices: current?.minChoices ?? step.minChoices, maxChoices: current?.maxChoices ?? step.maxChoices,
        choices: [],
      };
      productWrite.steps.push(stepWrite);
      const currentChoices = current?.choices ?? [];
      const claimedChoices = new Set();
      let choicePosition = latestPosition(currentChoices) + 1;
      for (const choice of step.choices) {
        const choiceKey = `choice:${item.ref}:${step.ref}:${choice.ref}`;
        const choiceLabel = `${label} · ${choice.name}`;
        const linked = choice.productRef ? linkedProducts.get(choice.productRef) : null;
        if (linked?.saleUnit === "kg") {
          issue(choiceKey, `Le produit au poids « ${linked.name} » ne peut pas servir de choix.`);
          continue;
        }
        if (choice.productRef && (!linked || sameTarget(productWrite, linked))) {
          issue(choiceKey, `Produit lié manquant ou identique pour « ${choiceLabel} ».`);
          continue;
        }
        const matched = resolve(choiceKey, choiceLabel, matchChoices(current, choice.ref, (saved) => {
          if (linked) return saved.choiceType === "linked_product" && linked.id !== null && linked.id === saved.linkedProductId;
          return saved.choiceType === "simple" && exactName(choice.name, saved.name);
        }));
        if (matched === undefined) continue;
        if (matched && claimedChoices.has(matched.templateId)) {
          issue(choiceKey, `Plusieurs choix correspondent à « ${choiceLabel} ».`);
          continue;
        }
        if (matched && choice.productRef && (matched.choiceType !== "linked_product" || matched.linkedProductId !== linked.id)) {
          issue(choiceKey, `Le produit lié de « ${choiceLabel} » diffère de la fiche existante.`);
          continue;
        }
        if (matched) claimedChoices.add(matched.templateId);
        const alreadyAssigned = matched && !matched.unassigned;
        const extraPriceCents = choice.extraPriceCents ?? matched?.extraPriceCents ?? 0;
        if (alreadyAssigned) updatePrice(choiceKey, choiceLabel, matched.extraPriceCents, extraPriceCents);
        else create(choiceKey, choiceLabel, extraPriceCents);
        imageTarget(choiceKey, choiceLabel, "choice", matched, choice.image);
        stepWrite.choices.push({
          id: alreadyAssigned ? matched.id : null, templateId: matched?.templateId ?? null, ref: matched?.ref ?? choice.ref,
          name: matched?.name ?? choice.name,
          position: alreadyAssigned ? matched.position : choicePosition++, linkedProductRef: choice.productRef,
          linkedProductId: linked?.id ?? matched?.linkedProductId ?? null,
          extraPriceCents, previousExtraPriceCents: matched?.extraPriceCents ?? null, imageKey: choiceKey,
        });
      }
      const activeCount = currentChoices.filter((choice) => choice.active).length
        + stepWrite.choices.filter((choice) => choice.id === null).length;
      if (activeCount < stepWrite.minChoices) issue(stepKey, `Ajoutez assez de choix pour atteindre le minimum de « ${label} ».`);
      // Reassigning a template must preserve the order already chosen for this product and its step name.
      if (old?.customizationOrderMode === "default" || (current && !exactName(current.name, step.name))) continue;
      const sharing = shareOptionStep({
        step: stepWrite, current, groups: optionGroups, usedGroups: usedOptionGroups, existingTemplates,
      });
      if (sharing?.reused || (sharing && current)) {
        const change = {
          key: stepKey, label: `${label} · ${sharing.reused ? "Réutiliser l’étape partagée" : "Créer une étape pour ses choix"}`,
          action: current ? "update" : "match",
        };
        if (current) changes.push(change);
        else Object.assign(changes.find((row) => row.key === stepKey), change);
      }
    }
  }

  const revision = createHash("sha256").update(JSON.stringify({ catalog, snapshot, resolutions })).digest("hex");
  return { revision, changes, issues, imageTargets, notes, operations };
};

module.exports = { normalizeCatalogImport, optionChoiceIdentity, planCatalogImport, VARIANT_STEP_REF, variantNameKey };
