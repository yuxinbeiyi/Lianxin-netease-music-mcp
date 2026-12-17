import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Readable } from "node:stream";

const sourceUrl = new URL("../src/server.js", import.meta.url);
const source = (await fs.readFile(sourceUrl, "utf8"))
  .replace(/^#!.*\n/, "").replace(/^import .*;\r?\n/gm, "")
  .replaceAll("import.meta.url", JSON.stringify(sourceUrl.href));
const definitions = source.slice(0, source.lastIndexOf("main().catch("));
let checked = 0;

function fixture(setup = "") {
  const context = vm.createContext({
    fs, path, pathToFileURL, fileURLToPath, execFile, promisify, McpServer, z,
    process: { env: { ...process.env }, platform: process.platform },
    console: { error() {} }, URL, Buffer, setTimeout, clearTimeout, AbortSignal, Readable,
  });
  vm.runInContext(definitions, context);
  vm.runInContext(`
    let saved = { id: "9", name: "Original", artist: "Artist", durationMs: 10000, active: true };
    let calls = [], batches = 0, loads = 0;
    const realPlay = playTrackById;
    readState = async () => saved;
    writeState = async state => { saved = state; };
    getRoamingTracks = async () => { batches++; return [{id:"1",name:"One"},{id:"2",name:"Two"},{id:"3",name:"Three"}]; };
    probeTrackPlayable = async () => ({ok:true});
    getPlayerStatus = async () => ({data:{position:0, duration:10, playing:true, paused:false}});
    playTrackById = async (id, options = {}) => {
      calls.push(String(id));
      saved = {id:String(id), name:String(id), durationMs:10000, active:true};
      recordPlaybackInQueue(saved, options);
      return saved;
    };
    async function request(route, body = {}) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]);
      req.method = "POST"; req.url = route; req.headers = {"x-lianxin-bridge":"1"};
      let response;
      await handleWebApi(req, {writeHead(status) {this.status=status;},
        end(text) {response={status:this.status,...JSON.parse(text)};}});
      return response;
    }
    ${setup}
  `, context);
  return async expression => JSON.parse(JSON.stringify(await vm.runInContext(expression, context)) ?? "null");
}

async function check(name, run) {
  await run();
  checked++;
  console.log(`ok ${checked} - ${name}`);
}

await check("start, idempotent start, queue consumption and refill", async () => {
  const run = fixture(`getRoamingTracks = async () => {
    batches++;
    return [1,2,3].map(offset => ({id:String((batches-1)*3+offset), name:"Song"}));
  };`);
  assert.equal((await run("playRoamingTrack(true)")).roaming.active, true);
  await run("playRoamingTrack(true)");
  assert.deepEqual(await run("calls"), ["1"]);
  await run("serverNextTrack()");
  await run("serverNextTrack()");
  await run("serverNextTrack()");
  assert.deepEqual(await run("calls"), ["1", "2", "3", "4"]);
  assert.equal(await run("batches"), 2);
  assert.equal(await run("serverPlayMode"), "sequence");
});

await check("skip VIP, preserve recommendation order and deduplicate", async () => {
  const run = fixture(`probeTrackPlayable = async id => id === "1" ? {ok:false,reason:"vip"} : {ok:true};`);
  assert.equal((await run("playRoamingTrack(true)")).queueIndex, 1);
  await run("serverNextTrack()");
  await assert.rejects(run("serverNextTrack()"), /没有新的可播歌曲/);
  assert.deepEqual(await run("calls"), ["2", "3"]);
  assert.equal(await run("batches"), 3);
});

await check("unplayable recommendations are bounded to two batches", async () => {
  const run = fixture(`probeTrackPlayable = async () => ({ok:false,reason:"vip"});`);
  await assert.rejects(run("playRoamingTrack(true)"), /会员\/版权限制/);
  assert.equal(await run("batches"), 2);
  assert.equal(await run("serverRoaming.active"), false);
  assert.equal(await run("saved.id"), "9");
});

await check("network failures remain network failures and halt auto advance", async () => {
  const run = fixture(`probeTrackPlayable = async () => ({ok:false,reason:"other",message:"Network connection failed"});`);
  await assert.rejects(run("playRoamingTrack(true)"), /Network connection failed/);
  await run("maybeServerAutoAdvance()");
  await run('serverNextTrack("auto")');
  assert.deepEqual(await run("calls"), []);
  assert.equal(await run("batches"), 1);
  assert.equal(await run("serverRoaming.error"), "Network connection failed");
});

await check("stop roaming retains song, queue and index", async () => {
  const run = fixture();
  await run("playRoamingTrack(true)");
  const before = await run("({saved,serverQueue,serverQueueIndex})");
  await run("stopRoaming()");
  assert.deepEqual(await run("({saved,serverQueue,serverQueueIndex})"), before);
  assert.deepEqual(await run("serverRoaming"), {active:false,error:""});
});

await check("cancel while obtaining recommendations never plays", async () => {
  const run = fixture(`getRoamingTracks = async () => { stopRoaming(); return [{id:"1"}]; };`);
  await assert.rejects(run("playRoamingTrack(true)"), /已取消/);
  assert.deepEqual(await run("calls"), []);
  assert.equal(await run("serverRoaming.error"), "");
});

await check("cancel while resolving stream leaves original state intact", async () => {
  const run = fixture(`
    playTrackById = realPlay;
    getTrackDetail = async () => ({name:"New",artist:"Artist",durationMs:10000});
    getLyrics = async () => ({lines:[]});
    getTrackWikiMetadata = async () => ({});
    inferStyle = () => "";
    neteaseModule = async () => ({
      getTrackUrl: async () => { stopRoaming(); return "https://example.invalid/song"; },
      mpvPlayer: {load:async () => {loads++;}}
    });
  `);
  await assert.rejects(run("playRoamingTrack(true)"), /已取消/);
  assert.equal(await run("saved.id"), "9");
  assert.equal(await run("loads"), 0);
  assert.deepEqual(await run("serverRoaming"), {active:false,error:""});
});

await check("normal playback cancels roaming before probing", async () => {
  const run = fixture(`playTrackById = realPlay; serverRoaming.active = true;
    assertTrackPlayable = async () => { throw new Error("unavailable"); };`);
  await assert.rejects(run('playTrackById("8")'), /unavailable/);
  assert.equal(await run("serverRoaming.active"), false);
});

await check("single-song roaming queue advances automatically at EOF", async () => {
  const run = fixture(`getRoamingTracks = async () => [{id:String(++batches)}];`);
  await run("playRoamingTrack(true)");
  await run("getPlayerStatus = async () => ({data:{position:10,duration:10,playing:true,paused:true}})");
  await run("maybeServerAutoAdvance()");
  assert.deepEqual(await run("calls"), ["1", "2"]);
});

await check("user pause does not advance", async () => {
  const run = fixture();
  await run("playRoamingTrack(true)");
  await run("getPlayerStatus = async () => ({data:{position:5,duration:10,playing:true,paused:true}})");
  await run("maybeServerAutoAdvance()");
  assert.deepEqual(await run("calls"), ["1"]);
});

await check("history is bounded to 100 songs", async () => {
  const run = fixture(`getRoamingTracks = async () => [{id:String(++batches)}];`);
  await run("playRoamingTrack(true)");
  for (let count = 0; count < 104; count++) await run("serverNextTrack()");
  assert.equal(await run("serverQueue.length"), 100);
  assert.equal(await run("serverQueueIndex"), 99);
  assert.equal(await run("serverQueue[99].id"), "105");
});

await check("empty state response is safe", async () => {
  assert.equal((await fixture()("buildQueueResponse(null)")).active, false);
});

await check("queue replacement and mode changes exit roaming", async () => {
  for (const route of ["/api/queue", "/api/play-mode"]) {
    const run = fixture();
    await run("playRoamingTrack(true)");
    assert.equal((await run(`request(${JSON.stringify(route)}, {tracks:[{id:"8"}],mode:"shuffle"})`)).status, 200);
    assert.equal(await run("serverRoaming.active"), false);
    assert.equal(await run("saved.id"), "1");
  }
});

await check("stop cancels a queued start rather than restarting later", async () => {
  const run = fixture(`let release;
    controlOperation = new Promise(resolve => {release=resolve;});
    const pendingStart = request("/api/roaming/start");`);
  await run('request("/api/roaming/stop")');
  await run("release()");
  const result = await run("pendingStart");
  assert.equal(result.status, 500);
  assert.match(result.message, /已取消/);
  assert.deepEqual(await run("calls"), []);
  assert.equal(await run("serverRoaming.active"), false);
});

await check("stop while auto advance is queued does not switch songs", async () => {
  const run = fixture(`
    serverRoaming.active = true;
    getPlayerStatus = async () => {stopRoaming(); return {data:{position:10,duration:10,playing:true}};};
  `);
  await run("maybeServerAutoAdvance()");
  assert.deepEqual(await run("calls"), []);
});

await check("normal queue next retains existing behavior", async () => {
  const run = fixture(`
    serverQueue = [{id:"9"},{id:"8"}]; serverQueueIndex = 0;
    findPlayableNextInQueue = async () => ({track:{id:"8"},index:1});
  `);
  await run("serverNextTrack()");
  assert.deepEqual(await run("calls"), ["8"]);
  assert.equal(await run("serverQueueIndex"), 1);
  assert.equal(await run("serverRoaming.active"), false);
});

await check("previous cannot overwrite a queue changed during status lookup", async () => {
  const run = fixture(`
    serverRoaming.active = true; serverQueue = [{id:"8"},{id:"9"}]; serverQueueIndex = 1;
    getPlayerStatus = async () => {stopRoaming(); return {data:{position:1}};};
  `);
  await assert.rejects(run("serverPrevTrack()"), /已取消/);
  assert.deepEqual(await run("calls"), []);
});

await check("MCP timeout cancels pending start, but login errors remain intact", async () => {
  const timeout = fixture(`let requests=[];
    fetch = async url => {
      requests.push(url);
      if (requests.length === 1) throw Object.assign(new Error("request timeout"), {name:"TimeoutError"});
      return {};
    };`);
  const timed = await timeout('server._registeredTools.personal_fm.handler({action:"start"})');
  assert.equal(JSON.parse(timed.content[0].text).success, false);
  assert.equal((await timeout("requests")).length, 2);
  assert.match((await timeout("requests"))[1], /\/api\/roaming\/stop$/);
  const login = fixture(`let requests=[];
    fetch = async url => {requests.push(url); return {ok:false,json:async () => ({success:false,message:"Login expired"})};};`);
  const failed = await login('server._registeredTools.personal_fm.handler({action:"start"})');
  assert.equal(JSON.parse(failed.content[0].text).message, "Login expired");
  assert.equal((await login("requests")).length, 1);
});

console.log(`${checked} roaming self-checks passed (network and mpv mocked).`);
