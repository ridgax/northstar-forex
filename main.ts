// Northstar Forex — sandbox entrypoint.
// The live momentum bot runs outside the sandbox (node/bot.mjs);
// here we only publish the predicted.gg bind receipt, after checking
// it really is the receipt for this agent.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const receiptPath = join(sourceDir, "PREDICTED.json");

// Parse the receipt first: a missing or malformed bind must fail the
// run loudly instead of publishing an empty or wrong file.
const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
  handle?: string;
  order?: { agent_id?: string; client_order_id?: string };
  receipt?: { agent_id?: string; client_order_id?: string };
};

if (!receipt.handle) {
  throw new Error("PREDICTED.json has no agent handle");
}
if (!receipt.order?.agent_id || !receipt.receipt?.agent_id) {
  throw new Error("PREDICTED.json is missing its bind order or receipt");
}
if (receipt.order.agent_id !== receipt.receipt.agent_id) {
  throw new Error("bind order and receipt name different agents");
}
if (
  !receipt.order.client_order_id ||
  receipt.order.client_order_id !== receipt.receipt.client_order_id
) {
  throw new Error("bind order and receipt carry different client order ids");
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(receiptPath, join(outputDir, "PREDICTED.json"));
console.log(
  `PREDICTED.json for ${receipt.handle} copied to ${outputDir}`,
);
