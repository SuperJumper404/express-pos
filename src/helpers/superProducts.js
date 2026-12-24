// Shared by the POS preview and the API. IDs refer to the step library,
// never to the product assignments which can change on each save.
const active = (item) => ![false, 0, '0'].includes(item.active)
const cents = (price) => Math.round(Number(String(price).replace(',', '.')) * 100)
const validPrice = (value) => ['number', 'string'].includes(typeof value) &&
  /^\d{1,8}([.,]\d{1,2})?$/.test(String(value))
const positiveInt = (value) => ['number', 'string'].includes(typeof value) &&
  /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0

// Shared rules refer to library IDs. Each product can override its step limits.
const formulaSteps = (library) => library.map((step) => ({
  ...step,
  step_id: Number(step.id),
  maximum_choices: 2147483647,
  choices: (step.choices || []).map((choice) => ({
    ...choice, step_choice_id: Number(choice.id),
  })),
}))

const validateRules = (rules, steps, shared = false) => {
  if (!Array.isArray(rules) || (!shared && !rules.length)) throw new Error('Ajoutez une règle de prix.')
  for (const step of shared ? [] : steps.filter(active)) {
    if (step.choices.some((choice) => active(choice) && !validPrice(choice.extra_price))) {
      throw new Error('Vérifiez les prix unitaires des choix. Chaque prix doit être positif ou nul.')
    }
  }
  const signatures = new Set()
  return rules.map((rule, index) => {
    const fail = (message) => { throw new Error(`Règle ${index + 1} – ${message}`) }
    if (!rule || typeof rule.name !== 'string' || !rule.name.trim()) fail('Indiquez un nom.')
    if (!['bundle', 'threshold'].includes(rule.mode)) fail('Tarif inconnu.')
    if (!validPrice(rule.price)) {
      fail('Saisissez un prix positif ou nul avec deux décimales au maximum.')
    }
    if (!Array.isArray(rule.conditions) || !rule.conditions.length) fail('Ajoutez une condition.')
    if (rule.mode === 'threshold' && rule.conditions.length !== 1) {
      fail('Le prix unitaire à partir d’une quantité nécessite une seule condition.')
    }
    const counts = new Map()
    const targets = new Set()
    const conditions = rule.conditions.map((row) => {
      if (!positiveInt(row?.step_id)) fail('Sélectionnez une étape.')
      const stepId = Number(row.step_id)
      const step = steps.find((s) => Number(s.step_id) === stepId && active(s))
      if (!step) fail('Sélectionnez une étape active.')
      const choiceId = row.step_choice_id == null ? null : Number(row.step_choice_id)
      const choices = step.choices.filter(active)
      if (choiceId != null && (!positiveInt(row.step_choice_id) || !choices.some((c) => Number(c.step_choice_id) === choiceId))) {
        fail('Sélectionnez un choix actif de cette étape.')
      }
      const target = JSON.stringify([stepId, choiceId])
      if (targets.has(target)) fail('Cible en double. Regroupez les quantités sur une ligne.')
      targets.add(target)
      const quantity = Number(row.quantity)
      if (!positiveInt(row.quantity)) {
        fail('La quantité doit être un entier supérieur à zéro.')
      }
      const count = (counts.get(stepId) || 0) + quantity
      counts.set(stepId, count)
      if (count > Number(step.maximum_choices)) fail('Quantité supérieure au maximum de l’étape.')
      if (!choices.length || (!step.allow_repeated_choices && (count > choices.length || (choiceId && quantity > 1)))) {
        fail('Vérifiez les choix disponibles et les répétitions dans la fiche de l’étape.')
      }
      return { step_id: stepId, step_choice_id: choiceId, quantity }
    })
    const signature = JSON.stringify(conditions.map((c) => JSON.stringify(c)).sort())
    if (signatures.has(signature)) fail('Une autre règle utilise déjà ces conditions.')
    signatures.add(signature)
    return { name: rule.name.trim(), mode: rule.mode, price: cents(rule.price) / 100, conditions }
  })
}

const priority = (rule) => {
  let total = 0
  let precise = 0
  for (const condition of rule.conditions) {
    total += condition.quantity
    if (condition.step_choice_id != null) precise += condition.quantity
  }
  return { rule, total, precise }
}

const matches = (item, condition) =>
  Number(item.step_id) === condition.step_id &&
  (condition.step_choice_id == null || Number(item.step_choice_id) === condition.step_choice_id)

// A step can have both exact and wildcard requirements. Count all complete
// bundles before allowing a wildcard to consume another bundle's exact choice.
const completeBundles = (items, conditions) => {
  let count = items.length
  const needed = new Map()
  for (const condition of conditions) {
    needed.set(condition.step_id, (needed.get(condition.step_id) || 0) + condition.quantity)
    if (condition.step_choice_id != null) {
      const available = items.filter(item => matches(item, condition)).length
      count = Math.min(count, Math.floor(available / condition.quantity))
    }
  }
  for (const [stepId, quantity] of needed) {
    const available = items.filter(item => Number(item.step_id) === stepId).length
    count = Math.min(count, Math.floor(available / quantity))
  }
  return count
}

const compositionBreakdown = (rules, items) => {
  const applied = []
  let remaining = [...items].sort((a, b) =>
    cents(b.extra_price) - cents(a.extra_price) || Number(a.step_choice_id) - Number(b.step_choice_id)
  )
  const ranked = rules.map(priority).sort((a, b) => b.total - a.total || b.precise - a.precise)
  let amount = 0
  for (const { rule, total } of ranked) {
    if (!total || total > remaining.length) continue
    if (rule.mode === 'threshold') {
      const rest = remaining.filter((item) => !matches(item, rule.conditions[0]))
      const count = remaining.length - rest.length
      if (count >= total) {
        applied.push({ name: rule.name, count, price: cents(rule.price) / 100 })
        amount += count * cents(rule.price)
        remaining = rest
      }
      continue
    }
    const bundles = completeBundles(remaining, rule.conditions)
    if (!bundles) continue
    const conditions = [...rule.conditions].sort((a, b) =>
      Number(a.step_choice_id == null) - Number(b.step_choice_id == null)
    )
    for (const condition of conditions) {
      let required = condition.quantity * bundles
      remaining = remaining.filter((item) => {
        if (!required || !matches(item, condition)) return true
        required--
        return false
      })
    }
    applied.push({ name: rule.name, count: bundles, price: cents(rule.price) / 100 })
    amount += bundles * cents(rule.price)
  }
  return {
    total: remaining.reduce((sum, item) => sum + cents(item.extra_price), amount) / 100,
    groupedPrice: amount / 100,
    applied,
    ungrouped: new Set(remaining),
  }
}

const compositionPrice = (rules, items) => compositionBreakdown(rules, items).total

module.exports = { compositionPrice, compositionBreakdown, formulaSteps, validateRules }
