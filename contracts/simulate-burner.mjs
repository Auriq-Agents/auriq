#!/usr/bin/env node
// Simulates AuriqFeeBurner's buy-and-burn against live Robinhood Chain state with eth_call (nothing is sent).
//   node simulate-burner.mjs <token> [<token> ...]      (SIM_ETH=0.001 by default)
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbi, encodeDeployData, decodeErrorResult, parseEther, formatEther } from "viem";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const solc = createRequire(import.meta.url)("solc");

const input = {
  language: "Solidity",
  sources: {
    "AuriqFeeBurner.sol": { content: fs.readFileSync(path.join(HERE, "AuriqFeeBurner.sol"), "utf8") },
    "test/FeeBurnerHarness.sol": { content: fs.readFileSync(path.join(HERE, "test/FeeBurnerHarness.sol"), "utf8").replace("../AuriqFeeBurner.sol", "AuriqFeeBurner.sol") },
  },
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) throw new Error(errs.map((e) => e.formattedMessage).join("\n"));
const H = out.contracts["test/FeeBurnerHarness.sol"].FeeBurnerHarness;
const abi = H.abi;
const bytecode = "0x" + H.evm.bytecode.object;

const FACTORY = "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e";
const client = createPublicClient({ transport: http("https://rpc.mainnet.chain.robinhood.com") });
const fAbi = parseAbi([
  "struct L { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "function getLaunchedToken(address) view returns (L)",
  "function memeHook() view returns (address)",
]);
const cAbi = parseAbi(["function graduated() view returns (bool)"]);
const SIM_FROM = "0x00000000000000000000000000000000000b0a12";
const value = parseEther(process.env.SIM_ETH || "0.001");

const hook = await client.readContract({ address: FACTORY, abi: fAbi, functionName: "memeHook" });
for (const t of process.argv.slice(2)) {
  const l = await client.readContract({ address: FACTORY, abi: fAbi, functionName: "getLaunchedToken", args: [t] });
  const graduated = await client.readContract({ address: l.curve, abi: cAbi, functionName: "graduated" });
  const data = encodeDeployData({ abi, bytecode, args: [t, l.curve, l.poolFee, l.tickSpacing, hook, graduated] });
  try {
    await client.call({ account: SIM_FROM, data, value, stateOverride: [{ address: SIM_FROM, balance: parseEther("10") }] });
    console.log(t, "unexpected: no Result revert");
  } catch (e) {
    const raw = e.walk?.((x) => x?.data)?.data ?? e.data;
    try {
      const r = decodeErrorResult({ abi, data: raw });
      const [spent, burned, onCurve, before, after] = r.args;
      console.log(`${t} phase=${l.phase} graduated=${graduated} path=${onCurve ? "curve" : "v4 pool"} spent=${formatEther(spent)} ETH burned=${formatEther(burned)} supply ${formatEther(before)} -> ${formatEther(after)} (drop ${formatEther(before - after)}) ${before - after === burned && burned > 0n ? "OK" : "FAIL"}`);
    } catch {
      console.log(t, "call failed:", e.shortMessage || e.message);
    }
  }
}
