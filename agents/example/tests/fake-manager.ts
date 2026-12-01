// A stand-in for `wrathplus-manager agents` in tests: the same arguments and JSON, against the
// registry under `--repo`/wrathplus-config, with no realm. It writes fake secret files so tests can
// check nothing echoes them, and appends each call's arguments to $FAKE_MANAGER_LOG.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_MANAGER_LOG) appendFileSync(process.env.FAKE_MANAGER_LOG, JSON.stringify(args) + "\n");
const repo = args[args.indexOf("--repo") + 1]!;
const root = join(repo, "wrathplus-config", "agents");
const registry = join(root, "agents.json");
type Agent = { name: string; account: string; port: number };
const load = (): Agent[] => (existsSync(registry) ? JSON.parse(readFileSync(registry, "utf8")) : []);
const save = (list: Agent[]) => { mkdirSync(root, { recursive: true }); writeFileSync(registry, JSON.stringify(list, null, 2)); };
const out = (code: number, body: unknown) => { console.log(JSON.stringify(body)); process.exit(code); };
const describe = (a: Agent) => ({ ...a, home: join(root, a.account) });

const [, command, word] = args;
if (args[0] !== "agents") out(2, { error: "Usage" });
if (command === "list") out(0, { agents: load().map(describe) });
if (command === "add") {
  const list = load();
  const account = `AGENT${(word ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase()}`.slice(0, 16);
  if (account === "AGENT") out(1, { error: "Give the agent a name with letters or digits." });
  if (account === "AGENTTAKEN") out(1, { error: `The realm already has an account ${account}.` });
  if (list.some((a) => a.account === account)) out(1, { error: `An agent already uses the account ${account}.` });
  const flag = args.indexOf("--port");
  let port = flag > 0 ? Number(args[flag + 1]) : 17950;
  while (flag < 0 && list.some((a) => a.port === port)) port++;
  const agent = { name: word!, account, port };
  mkdirSync(join(root, account), { recursive: true });
  writeFileSync(join(root, account, "password"), "FAKEPASSWORD123");
  writeFileSync(join(root, account, "token"), "FAKETOKEN0123456789ABCDEFGHJKLMN");
  save([...list, agent]);
  out(0, { agent: describe(agent) });
}
if (command === "remove") {
  const list = load();
  const agent = list.find((a) => a.account.toLowerCase() === word?.toLowerCase() || a.name.toLowerCase() === word?.toLowerCase());
  if (!agent) out(1, { error: `No agent called "${word}".` });
  save(list.filter((a) => a !== agent));
  const deleteFiles = args.includes("--delete-files");
  if (deleteFiles) rmSync(join(root, agent!.account), { recursive: true, force: true });
  out(0, { removed: describe(agent!), deleted_files: deleteFiles });
}
out(2, { error: "Usage" });
