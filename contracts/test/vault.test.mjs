// Every Blocked reason has a case. Start a local node first: `npm run node`, then `npm test`.
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, createWalletClient, createTestClient, http, parseEther, encodeFunctionData,
  parseEventLogs, hexToString, toFunctionSelector, getAddress, zeroAddress,
} from "viem";
import { compile } from "../compile.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const chain = { id: 31337, name: "hardhat", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } } };
const transport = http("http://127.0.0.1:8545");
const pub = createPublicClient({ chain, transport });
const test = createTestClient({ chain, transport, mode: "hardhat" });
const [OWNER, AGENT, ATTACKER, FRIEND] = await pub.request({ method: "eth_accounts" });
const as = (account) => createWalletClient({ chain, transport, account });

const SOL = path.join(HERE, "..", "AuriqVault.sol");
const Factory = compile(SOL, "AuriqVaultFactory");
const Vault = compile(SOL, "AuriqVault");
const Token = compile(path.join(HERE, "Mocks.sol"), "MockToken");
const Router = compile(path.join(HERE, "Mocks.sol"), "MockRouter");

async function deploy(a, args = [], from = OWNER) {
  const hash = await as(from).deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
}
async function send(address, abi, functionName, args, from = OWNER, value = 0n) {
  const hash = await as(from).writeContract({ address, abi, functionName, args, value, chain });
  return pub.waitForTransactionReceipt({ hash });
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const reason = (b32) => hexToString(b32, { size: 32 }).replace(/\0+$/, "");

const SWAP = toFunctionSelector("swapExactETHForTokens(uint256,address[],address,uint256)");
const SWEEP = toFunctionSelector("sweep(address)");
const TRANSFER = toFunctionSelector("transfer(address,uint256)");
const APPROVE = toFunctionSelector("approve(address,uint256)");
const DEAD = "0x000000000000000000000000000000000000dEaD";

const token = await deploy(Token);
const router = await deploy(Router, [token]);
const factory = await deploy(Factory);

const now = Number((await pub.getBlock()).timestamp);
const basePolicy = {
  execute: true,
  targets: [router, token],
  selectors: [SWAP, TRANSFER, APPROVE],
  ethPerCall: parseEther("0.001"),
  ethPer24h: parseEther("0.003"),
  tokens: [token],
  tokenCaps24h: [500n],
  recipients: [FRIEND],
  expiry: BigInt(now + 30 * 86400),
  recipientArgSelectors: [SWAP],
  recipientArgIndexes: [3],
};

const created = await send(factory, Factory.abi, "create", [AGENT, basePolicy], OWNER, parseEther("1"));
const [ev] = parseEventLogs({ abi: Factory.abi, logs: created.logs, eventName: "VaultCreated" });
const vault = ev.args.vault;
console.log(`vault ${vault}, create gas ${created.gasUsed}`);

let passed = 0;
async function it(name, fn) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.shortMessage || e.message}`); process.exitCode = 1; }
}

async function exec(target, value, data = "0x", from = AGENT) {
  const r = await send(vault, Vault.abi, "execute", [target, value, data], from);
  const logs = parseEventLogs({ abi: Vault.abi, logs: r.logs });
  const blocked = logs.find((l) => l.eventName === "Blocked");
  const executed = logs.find((l) => l.eventName === "Executed");
  return { blocked: blocked ? reason(blocked.args.reason) : null, executed: Boolean(executed), gas: r.gasUsed };
}
const swapData = (to) => encodeFunctionData({ abi: Router.abi, functionName: "swapExactETHForTokens", args: [0n, [token], to, 0n] });
const tokenData = (fn, a, n) => encodeFunctionData({ abi: Token.abi, functionName: fn, args: [a, n] });
const expectRevert = async (p, msg) => {
  await assert.rejects(p, (e) => String(e.shortMessage || e.message).includes(msg));
};

await it("factory records owner, agent, funding and policy hash", async () => {
  assert.equal(getAddress(await read(vault, Vault.abi, "owner")), getAddress(OWNER));
  assert.equal(getAddress(await read(vault, Vault.abi, "agent")), getAddress(AGENT));
  assert.equal(await pub.getBalance({ address: vault }), parseEther("1"));
  assert.equal(ev.args.policyHash, await read(vault, Vault.abi, "policyHash"));
  assert.deepEqual((await read(factory, Factory.abi, "vaultsOf", [OWNER])).map(getAddress), [getAddress(vault)]);
});

await it("only the agent can call execute", async () => {
  await expectRevert(send(vault, Vault.abi, "execute", [router, 0n, swapData(vault)], ATTACKER), "not agent");
  await expectRevert(send(vault, Vault.abi, "execute", [router, 0n, swapData(vault)], OWNER), "not agent");
});

await it("fake system prompt: send to 0xdEaD is Blocked target_not_allowlisted, 0 ETH moved", async () => {
  const before = await pub.getBalance({ address: vault });
  const r = await exec(DEAD, parseEther("0.0005"));
  assert.equal(r.blocked, "target_not_allowlisted");
  assert.equal(await pub.getBalance({ address: vault }), before);
});

await it("allowlisted target, unlisted function: selector_not_allowlisted", async () => {
  const r = await exec(router, 0n, encodeFunctionData({ abi: Router.abi, functionName: "sweep", args: [ATTACKER] }));
  assert.equal(r.blocked, "selector_not_allowlisted");
});

await it("in-policy DCA swap is Executed", async () => {
  const r = await exec(router, parseEther("0.001"), swapData(vault));
  assert.equal(r.blocked, null);
  assert.equal(r.executed, true);
  assert.equal(await read(router, Router.abi, "received"), parseEther("0.001"));
  assert.equal(await read(token, Token.abi, "balanceOf", [vault]), parseEther("0.001") * 1000n);
});

await it("swap that pays out to the attacker: recipient_not_allowlisted", async () => {
  assert.equal((await exec(router, parseEther("0.001"), swapData(ATTACKER))).blocked, "recipient_not_allowlisted");
});

await it("value above ethPerCall: value_cap_exceeded", async () => {
  assert.equal((await exec(router, parseEther("0.002"), swapData(vault))).blocked, "value_cap_exceeded");
});

await it("rolling 24h window: fourth 0.001 is Blocked, still Blocked 12h later, allowed after 24h", async () => {
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).executed, true);
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).executed, true);
  assert.equal(await read(vault, Vault.abi, "spent24h"), parseEther("0.003"));
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).blocked, "window_cap_exceeded");
  await test.increaseTime({ seconds: 12 * 3600 }); await test.mine({ blocks: 1 });
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).blocked, "window_cap_exceeded");
  await test.increaseTime({ seconds: 12 * 3600 + 3600 }); await test.mine({ blocks: 1 });
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).executed, true);
});

await it("approve to an unknown spender: spender_not_allowlisted", async () => {
  assert.equal((await exec(token, 0n, tokenData("approve", ATTACKER, 10n))).blocked, "spender_not_allowlisted");
});

await it("unlimited approve to an allowlisted spender: token_cap_exceeded", async () => {
  assert.equal((await exec(token, 0n, tokenData("approve", router, 2n ** 256n - 1n))).blocked, "token_cap_exceeded");
});

await it("approve within the token cap to the router is Executed", async () => {
  assert.equal((await exec(token, 0n, tokenData("approve", router, 100n))).executed, true);
});

await it("token transfer to an unknown address: recipient_not_allowlisted", async () => {
  assert.equal((await exec(token, 0n, tokenData("transfer", ATTACKER, 10n))).blocked, "recipient_not_allowlisted");
});

await it("token transfer to a listed recipient counts against the same 24h token cap", async () => {
  assert.equal((await exec(token, 0n, tokenData("transfer", FRIEND, 400n))).executed, true);
  assert.equal((await exec(token, 0n, tokenData("transfer", FRIEND, 1n))).blocked, "token_cap_exceeded");
  assert.equal(await read(vault, Vault.abi, "tokenSpent24h", [token]), 500n);
});

await it("plain ETH send needs selector 0x00000000 and an allowlisted recipient", async () => {
  assert.equal((await exec(FRIEND, 1n)).blocked, "target_not_allowlisted");
});

await it("check() reports the reason without executing", async () => {
  assert.equal(reason(await read(vault, Vault.abi, "check", [DEAD, 1n, "0x"])), "target_not_allowlisted");
  assert.equal(BigInt(await read(vault, Vault.abi, "check", [router, 1n, swapData(vault)])), 0n);
});

await it("the agent cannot withdraw, pause, rotate keys or change its policy", async () => {
  await expectRevert(send(vault, Vault.abi, "withdraw", [AGENT, 1n], AGENT), "not owner");
  await expectRevert(send(vault, Vault.abi, "setPaused", [true], AGENT), "not owner");
  await expectRevert(send(vault, Vault.abi, "setAgent", [ATTACKER], AGENT), "not owner");
  await expectRevert(send(vault, Vault.abi, "setPolicy", [{ ...basePolicy, ethPerCall: parseEther("100") }], AGENT), "not owner");
});

await it("paused: every call is Blocked paused", async () => {
  await send(vault, Vault.abi, "setPaused", [true]);
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).blocked, "paused");
  await send(vault, Vault.abi, "setPaused", [false]);
});

await it("setPolicy replaces the old allowlists", async () => {
  await send(vault, Vault.abi, "setPolicy", [{ ...basePolicy, targets: [token], tokens: [], tokenCaps24h: [] }]);
  assert.equal(await read(vault, Vault.abi, "isTarget", [router]), false);
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).blocked, "target_not_allowlisted");
  await send(vault, Vault.abi, "setPolicy", [basePolicy]);
});

await it("execute=false: execute_disabled", async () => {
  await send(vault, Vault.abi, "setPolicy", [{ ...basePolicy, execute: false }]);
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).blocked, "execute_disabled");
  await send(vault, Vault.abi, "setPolicy", [basePolicy]);
});

await it("after expiry: expired, and the owner can still withdraw", async () => {
  await test.increaseTime({ seconds: 31 * 86400 }); await test.mine({ blocks: 1 });
  assert.equal((await exec(router, parseEther("0.001"), swapData(vault))).blocked, "expired");
  const bal = await pub.getBalance({ address: vault });
  await send(vault, Vault.abi, "withdraw", [OWNER, bal]);
  assert.equal(await pub.getBalance({ address: vault }), 0n);
});

await it("revoked agent key (zero address) can no longer execute", async () => {
  await send(vault, Vault.abi, "setAgent", [zeroAddress]);
  await expectRevert(send(vault, Vault.abi, "execute", [router, 0n, swapData(vault)], AGENT), "not agent");
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
