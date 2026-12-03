add_task(async function nullLoadInfoPassesThroughUntouched() {
  const manager = brandModule("BrandTunnelManager");
  const sentinel = { direct: true };
  let cancelCalls = 0;
  let results = 0;
  manager.applyFilter(
    {
      loadInfo: null,
      cancel() {
        cancelCalls++;
      },
    },
    sentinel,
    {
      onProxyFilterResult(result) {
        results++;
        Assert.equal(result, sentinel);
      },
    },
  );
  Assert.equal(results, 1);
  Assert.equal(cancelCalls, 0);
});

add_task(async function bridgeStdoutIsSplitAndDrained() {
  const { readBridgePort } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs",
  );
  const chunks = ["control add", "ress: 127.0.0.1:1234\nfirst log\n"];
  let releasePipe;
  const nextLog = new Promise(resolve => { releasePipe = resolve; });
  let finishDrain;
  const drained = new Promise(resolve => { finishDrain = resolve; });
  let reads = 0;
  const stdout = {
    async readString() {
      reads++;
      if (chunks.length) {
        return chunks.shift();
      }
      if (reads === 3) {
        return nextLog;
      }
      finishDrain();
      return "";
    },
  };
  Assert.equal(await readBridgePort(stdout), 1234);
  Assert.equal(reads, 3, "Reading logs starts before the bridge exits");
  releasePipe("another log");
  await drained;
  Assert.equal(reads, 4);
});
