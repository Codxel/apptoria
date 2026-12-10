const fs = require("node:fs");
const path = require("node:path");

/** Fictional sample data for a preview. Never real data. */
const orders = [
  { id: 1, customer: "Ana Example", amount: 12.5 },
  { id: 2, customer: "Ben Sample", amount: 30 },
  { id: 3, customer: "Carla Test", amount: 7.25 },
];
fs.writeFileSync(path.join(__dirname, "data.json"), `${JSON.stringify({ orders }, null, 2)}\n`);
console.log(`seeded ${orders.length} orders`);
