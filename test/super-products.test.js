const test = require('node:test')
const assert = require('node:assert/strict')
const { compositionPrice, validateRules } = require('../src/helpers/superProducts')
const { buildOrderQuoteModule } = require('../src/modules/m_orderQuote')
const { buildProductModule } = require('../src/modules/m_products')
const { buildProductController } = require('../src/controllers/c_products')
const { getStepFormulas, replaceStepFormulas } = require('../src/modules/m_customizations')
const { buildCustomizationController } = require('../src/controllers/c_customizations')
// The legacy order module opens a database connection on import.
const db = require.resolve('../src/config/db')
require.cache[db] = { loaded: true, exports: {} }
const { buildOrderArchiveModule } = require('../src/modules/m_orders')
delete require.cache[db]

const condition = (step_id, step_choice_id = null, quantity = 1) => ({ step_id, step_choice_id, quantity })
const rule = (price, ...conditions) => ({ name: 'Formule', mode: 'bundle', price, conditions })
const choice = (step_id, step_choice_id, extra_price) => ({ step_id, step_choice_id, extra_price })
const donut = choice(5, 50, '2.80')
const donuts = n => Array.from({ length: n }, (_, i) => i % 2 ? choice(5, 51, 2.8) : donut)
const box = rule(7, condition(5, null, 4))
const step = { step_id: 5, maximum_choices: 12, allow_repeated_choices: true, choices: donuts(2) }

const resolved = {
  ...step, product_step_id: 25, minimum_choices: 0,
  choices: donuts(2).map((item, index) => ({ ...item, product_step_choice_id: 101 + index })),
}
const configs = async () => new Map([[42, [resolved]]])
const xyz = rule(5, condition(1, 10), condition(2, 20), condition(3, 30))
test('réserve chaque choix précis avant de compléter les lots avec les choix libres', async () => {
  const pair = rule(5, condition(5, 50), condition(5))
  const repeat = { ...resolved, choices: resolved.choices.map((c, i) => ({ ...c, extra_price: i ? 3 : 4 })) }
  const { quoteOrderItems } = buildOrderQuoteModule({
    repository: { getProducts: async () => [{ id: 42, price: 8, vat_rate: 10, choice_formulas: [pair] }] },
    getResolvedProductConfigurations: async () => new Map([[42, [repeat]]]),
  })
  const quote = selectedChoiceIds => quoteOrderItems({ shopId: 1, items: [{ productId: 42, quantity: 1, selectedChoiceIds }] })
  assert.equal((await quote([101, 102, 101, 102])).total, 18)
  assert.equal((await quote([101, 102, 102, 102])).total, 19)
  assert.equal((await quote([101, 101, 101, 102, 102])).total, 21)
})
test('la boutique de la session décide des formules accessibles', async () => {
  const calls = []
  const controller = buildCustomizationController({ catalog: {
    getStepFormulas(params) { calls.push(params); return [xyz] },
    replaceStepFormulas(params) { calls.push(params); return params.rules },
  } })
  const res = { status(code) { this.code = code; return this }, json(body) { this.body = body } }
  const req = { shopid: 7, body: { shopid: 99, rules: [xyz] } }
  await controller.getStepFormulas(req, res)
  assert.equal(res.code, 200)
  assert.deepEqual(res.body.data, [xyz])
  await controller.replaceStepFormulas(req, res)
  assert.equal(res.code, 200)
  assert.deepEqual(calls, [{ shopId: 7 }, { shopId: 7, rules: [xyz] }])
})

test('trois choix de la même étape, un choix hors formule et une option imbriquée', async () => {
  const sameStep = { ...xyz, conditions: xyz.conditions.map(row => ({ ...row, step_id: 1 })) }
  const parent = { step_id: 1, product_step_id: 40, minimum_choices: 0, maximum_choices: 4,
    choices: [2, 4, 10, 0.75].map((extra, i) => ({
      step_choice_id: (i + 1) * 10, product_step_choice_id: 100 + i, extra_price: extra,
    })) }
  Object.assign(parent.choices[0], {
    choice_type: 'linked_product', linked_product_id: 77,
    linked_product_customization_steps: [{
      product_step_id: 70, minimum_choices: 0, maximum_choices: 1,
      choices: [{ product_step_choice_id: 201, extra_price: 0.5 }],
    }],
  })
  const { quoteOrderItems } = buildOrderQuoteModule({
    repository: { getProducts: async () => [{ id: 42, price: 8, vat_rate: 10, choice_formulas: [sameStep] }] },
    getResolvedProductConfigurations: async () => new Map([[42, [parent]]]),
  })
  const { total, resolvedItems } = await quoteOrderItems({ shopId: 1, items: [{
    productId: 42, quantity: 1, selectedChoiceIds: [100, 103, 101, 102],
    linkedChoiceConfigurations: [{ choice_id: 100, selected_product_step_choice_ids: [201] }],
  }] })
  assert.equal(total, 14.25)
  assert.deepEqual(resolvedItems[0].selectedChoices.map(c => c.extra_price), [0, 0.5, 0.75, 0, 0])
})
const menuSteps = [2, 4, 10, 1.25].map((price, i) => ({
  step_id: i + 1, product_step_id: 50 + i, minimum_choices: 0, maximum_choices: 1,
  choices: [{ step_choice_id: 10 * (i + 1), product_step_choice_id: 100 + i, extra_price: price }],
}))

test('formules partagées, base conservée, aucun cumul entre produits ou compositions', async () => {
  const saved = [42, 43].map(id => ({
    id, price: '8.00', vat_rate: 10, shopid: 1, choice_formulas: JSON.stringify([xyz]),
  }))
  const connection = { query: async (sql, params) => {
    assert.match(sql, /shop_customization_formulas/)
    return [saved.filter(p => !params[1] || params[1].includes(p.id))]
  } }
  const configurations = async () => new Map(saved.map(p => [p.id, menuSteps]))
  const { quoteOrderItems } = buildOrderQuoteModule({ getResolvedProductConfigurations: configurations })
  const line = (productId, ...selectedChoiceIds) => ({ productId, selectedChoiceIds, quantity: 1, price: 99 })
  const quote = (...items) => quoteOrderItems({ shopId: 1, connection, items })
  const full = line(42, 100, 101, 102)
  assert.equal((await quote(line(42))).total, 8)
  assert.equal((await quote(line(42, 100, 101))).total, 14)
  assert.equal((await quote(full)).total, 13)
  assert.equal((await quote(line(43, 102, 101, 100, 103))).total, 14.25)
  assert.equal((await quote({ ...full, quantity: 2 })).total, 26)
  for (const id of [42, 43]) {
    assert.equal((await quote(line(42, 100, 101), line(id, 102))).total, 32)
  }
  const model = buildProductModule({ connection, getResolvedProductConfigurations: configurations })
  const products = await model.mAllProduct(1)
  assert.equal(products[0].choice_formulas[0].name, xyz.name)
  assert.equal(products[1].choice_formulas[0].price, 5)
  assert.equal(products[0].price, '8.00')
})

test('étapes et choix du commerce uniquement, sauvegarde et suppression de la dernière formule', async () => {
  const saved = new Map()
  const connection = { query: async (sql, params) => {
    if (sql.includes('FROM customization_steps step')) {
      assert.deepEqual(params, [7])
      return [menuSteps.map(step => ({
        step_id: step.step_id, step_active: 1, choice_id: step.choices[0].step_choice_id,
        choice_active: 1, choice_type: 'simple', default_extra_price: 0,
      }))]
    }
    if (sql.includes('INSERT INTO shop_customization_formulas')) {
      saved.set(params[0], JSON.parse(params[1]))
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('FROM shop_customization_formulas')) {
      return [saved.has(params[0]) ? [{ rules: saved.get(params[0]) }] : []]
    }
    throw new Error(sql)
  } }
  const save = rules => replaceStepFormulas({ shopId: 7, rules, connection })
  const read = shopId => getStepFormulas({ shopId, connection })
  await save([xyz])
  assert.deepEqual(await read(7), [xyz])
  assert.deepEqual(await read(8), [])
  await assert.rejects(save([rule(1, condition(1, 99))]), { code: 'STEP_FORMULAS_INVALID' })
  await assert.rejects(save([rule(1, condition(1, 20))]), { code: 'STEP_FORMULAS_INVALID' })
  await assert.rejects(save(null), { code: 'STEP_FORMULAS_INVALID' })
  assert.deepEqual(await read(7), [xyz])
  await save([])
  assert.deepEqual(await read(7), [])
})
test('la borne et les clients retrouvent le nom de la formule dans la liste et le détail', async () => {
  const saved = [{ id: 42, super_rules: [box] }]
  const controller = buildProductController({ products: {
    mAllProduct: async () => saved, mDetailProduct: async () => saved,
  } })
  for (const action of ['allProduct', 'detailProduct']) {
    const res = { status() { return this }, json(body) { this.body = body } }
    const req = { shopid: 1, sessionSubject: 'service_point', params: { id: 42 } }
    await controller[action](req, res)
    assert.equal(res.body.data[0].super_rules[0].name, 'Formule')
    assert.deepEqual(res.body.data[0].super_rules[0].conditions, box.conditions)
    await controller[action]({ ...req, sessionSubject: 'staff' }, res)
    assert.equal(res.body.data[0].super_rules[0].name, 'Formule')
  }
})
test('un supplément imbriqué reste facturé une seule fois en plus du lot', async () => {
  const nested = { ...resolved, choices: [{
    ...resolved.choices[0], choice_type: 'linked_product', linked_product_id: 8,
    linked_product_customization_steps: [{
      product_step_id: 12, minimum_choices: 0, maximum_choices: 1,
      choices: [{ product_step_choice_id: 201, extra_price: '0.50' }],
    }],
  }] }
  const { quoteOrderItems } = buildOrderQuoteModule({
    repository: { getProducts: async () => [{ id: 42, price: 0, vat_rate: 10, super_rules: [box] }] },
    getResolvedProductConfigurations: async () => new Map([[42, [nested]]]),
  })
  const { total, resolvedItems } = await quoteOrderItems({ shopId: 1, items: [{
    productId: 42, quantity: 1, selectedChoiceIds: [101, 101, 101, 101],
    linkedChoiceConfigurations: [{ choice_id: 101, selected_product_step_choice_ids: [201] }],
  }] })
  assert.equal(total, 7.5)
  assert.deepEqual(resolvedItems[0].selectedChoices.map(c => c.extra_price), [0, 0.5, 0, 0, 0])
})
test('si une étape partagée change, un lot devenu impossible ne passe pas au plein tarif', async () => {
  const saved = { id: 42, price: 0, vat_rate: 10, super_rules: [box] }
  const invalid = async () => new Map([[42, [{ ...resolved, maximum_choices: 2 }]]])
  const { quoteOrderItems } = buildOrderQuoteModule({
    repository: { getProducts: async () => [saved] }, getResolvedProductConfigurations: invalid,
  })
  await assert.rejects(quoteOrderItems({ shopId: 1, items: [
    { productId: 42, selectedChoiceIds: [101, 102], quantity: 1 },
  ] }), { code: 'SUPER_RULES_INVALID' })
  const connection = { query: async () => [[saved]] }
  const model = buildProductModule({ connection, getResolvedProductConfigurations: invalid })
  assert.equal((await model.mAllProduct(1))[0].customization_available, false)
})
test('historique au prix vendu même si le produit change et sans règles internes', async () => {
  const { hydrateArchivedDetails } = buildOrderArchiveModule({ repository: {
    findArchiveSnapshots: async () => [
      { archivesdetail_id: 7, unit_extra_price: 0 },
      { archivesdetail_id: 7, unit_extra_price: '0.50' },
    ],
  } })
  const [detail] = await hydrateArchivedDetails([{
    archiveDetailsId: 7, price: 0, sold_unit_price: '7.50', super_rules: [box],
  }])
  assert.equal(detail.price, 7)
  assert.equal(detail.super_rules, undefined)
  assert.equal(detail.sold_unit_price, undefined)
})
test('devis recalculé en base, quantités et sélections préservées, aucun supplément fictif', async () => {
  const { quoteOrderItems } = buildOrderQuoteModule({ getResolvedProductConfigurations: configs })
  const connection = { query: async sql => [[{ id: 42, price: 0, vat_rate: 10,
    super_rules: sql.includes('super_rules') ? JSON.stringify([box]) : null }]] }
  const quote = selectedChoiceIds => quoteOrderItems({ shopId: 1, connection,
    items: [{ productId: 42, selectedChoiceIds, quantity: 2, price: 0.01 }] })
  const { total, resolvedItems } = await quote([101, 102, 102, 102])
  assert.equal(total, 14)
  assert.deepEqual(resolvedItems[0].selectedChoices.map(c => c.extra_price), [0, 0, 0, 0])
  await assert.rejects(quote([]), { code: 'SUPER_PRODUCT_EMPTY' })
})

test('enregistrement transactionnel, validation sur les étapes réelles et relecture', async () => {
  const writes = []
  const connection = { query: async (sql, params) => {
    writes.push({ sql, params })
    if (sql.includes('SELECT products.*, category')) return [[{ id: 42, shopid: 1, super_rules: JSON.stringify([box]) }]]
    if (sql.includes('SELECT shopid')) return [[{ shopid: 1 }]]
    if (sql.includes('SELECT products.*')) return [[]]
    return [{ insertId: 42, affectedRows: 1 }]
  } }
  const model = buildProductModule({ connection, withTransaction: fn => fn(connection),
    getResolvedProductConfigurations: configs, replaceProductConfiguration: async () => true })
  const data = { price: 0, shopid: 1, sale_unit: 'unit', customization_config: [step], super_rules: JSON.stringify([box]) }
  await assert.rejects(model.mAddProduct({ ...data, super_rules: [rule(2, condition(999))] }), { code: 'SUPER_RULES_INVALID' })
  await model.mAddProduct(data)
  await model.mUpdateProduct(data, 42, 1)
  assert.ok(writes.some(w => JSON.stringify(w.params).includes('bundle')))
  const [detail] = await model.mDetailProduct(42, 1)
  assert.deepEqual(detail.super_rules, [box])
  assert.equal(detail.minimum_commandable_price, null)
})

test('4 donuts, parfums au choix, par lots ou dès le seuil', () => {
  const threshold = { ...box, mode: 'threshold', price: 1.75 }
  const totals = r => [1, 3, 4, 5, 8].map(n => compositionPrice([r], donuts(n)))
  assert.deepEqual(totals(box), [2.8, 8.4, 7, 9.8, 14])
  assert.deepEqual(totals(threshold), [2.8, 8.4, 7, 8.75, 14])
  assert.equal(compositionPrice([box], Array(4).fill(donut)), 7)
  assert.equal(compositionPrice([box, rule(12, condition(5, null, 8))], donuts(8)), 12)
})
test('menus par étape, mixtes, précis et incomplets, indépendants de l’ordre des choix', () => {
  const burger = choice(1, 10, 7)
  const fries = choice(2, 20, 3)
  const soda = choice(3, 30, 2)
  const menu = [burger, fries, soda]
  const general = rule(11, condition(1), condition(2), condition(3))
  const mixed = rule(10.5, condition(1, 10), condition(2), condition(3))
  const precise = rule(10, condition(1, 10), condition(2, 20), condition(3, 30))
  assert.equal(compositionPrice([general], [burger, fries]), 10)
  assert.equal(compositionPrice([general], menu), 11)
  assert.equal(compositionPrice([general, mixed], menu), 10.5)
  assert.equal(compositionPrice([general, mixed, precise], [...menu].reverse()), 10)
  assert.equal(compositionPrice([general, precise], [...menu, soda]), 12)
  assert.equal(compositionPrice([rule(19.9, condition(1, null, 2), condition(2, null, 2), condition(3))],
    [burger, burger, fries, fries, soda]), 19.9)
})
test('un choix ne peut pas être utilisé deux fois', () => {
  const pair = rule(4, condition(5), condition(5, 50))
  assert.equal(compositionPrice([pair], [donut]), 2.8)
  assert.equal(compositionPrice([pair], donuts(2)), 4)
  assert.equal(compositionPrice([pair], [donut, choice(5, 52, 4), choice(5, 51, 3)]),
    compositionPrice([pair], [choice(5, 51, 3), donut, choice(5, 52, 4)]))
})
test('validation des montants, références, doublons, limites et répétitions', () => {
  assert.deepEqual(validateRules([{ ...box, price: '7,00' }], [step]), [box])
  for (const invalid of [[], [box, box], [rule(-1, condition(5))], [rule('', condition(5))],
    [rule('1.234', condition(5))], [rule(2, condition(6))], [rule(2, condition(5, 99))],
    [rule(2, condition(5, 50, 0))], [rule(2, condition(5, null, 13))],
    [rule(2, condition(5, 50, 8), condition(5, null, 5))], [rule(3)]]) {
    assert.throws(() => validateRules(invalid, [step]))
  }
  assert.throws(() => validateRules([rule(3, condition(5, 50, 2))], [{ ...step, allow_repeated_choices: false }]))
  assert.throws(() => validateRules([box], [{ ...step, choices: [{ ...donut, extra_price: -1 }] }]))
  assert.throws(() => validateRules([rule(3, condition(5, null, [4]))], [step]))
})
