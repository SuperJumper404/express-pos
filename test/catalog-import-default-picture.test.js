const assert = require("node:assert/strict");
const test = require("node:test");
const { buildProductController } = require("../src/controllers/c_products");

test("deleting an imported product keeps its shared default picture", async () => {
  const removed = [];
  const controller = buildProductController({
    products: {
      mDetailProduct: async () => [{ image: "default.png" }],
      mUsedProduct: async () => [{ cnt: 0 }],
      mDeleteProduct: async () => ({ affectedRows: 1 }),
    },
    publicImagePath: process.cwd(),
    fileSystem: {
      existsSync: () => true,
      unlinkSync: (file) => removed.push(file),
    },
  });
  const result = {};
  await controller.deleteProduct({ params: { id: 8 } }, {
    status(code) { result.status = code; return this; },
    json(payload) { result.payload = payload; return this; },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(removed, []);
});
