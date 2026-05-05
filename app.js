const ETHERSCAN_V2_API = "https://api.etherscan.io/v2/api";
const BSC_CHAIN_ID = "56";
const DEFAULT_RPC = "https://bsc-dataseed.binance.org/";
const STORAGE_KEY = "bsc-usdt-monitor";
const TX_CACHE_KEY = "bsc-usdt-monitor-tx-cache";
const BLOCK_CACHE_KEY = "bsc-usdt-monitor-block-cache";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const USER_DEPOSIT_METHODS = new Set(["0xc32f8841"]);
const OFFICIAL_DEPOSIT_METHODS = new Set(["0xa9059cbb", "transfer", "0x9265bb9d"]);
const WITHDRAW_METHODS = new Set(["withdrawtoken", "withdraw token", "0x96c0ec55"]);
const LOG_CHUNK_SIZE = 4500;
const TOKEN_DECIMALS = 18;

const els = {
  dataSource: document.querySelector("#dataSource"),
  rpcUrl: document.querySelector("#rpcUrl"),
  apiKey: document.querySelector("#apiKey"),
  days: document.querySelector("#days"),
  targetAddress: document.querySelector("#targetAddress"),
  tokenAddress: document.querySelector("#tokenAddress"),
  refreshBtn: document.querySelector("#refreshBtn"),
  statusText: document.querySelector("#statusText"),
  updatedAt: document.querySelector("#updatedAt"),
  dailyRows: document.querySelector("#dailyRows"),
  recentTx: document.querySelector("#recentTx"),
  officialTotal: document.querySelector("#officialTotal"),
  officialCount: document.querySelector("#officialCount"),
  userDepositTotal: document.querySelector("#userDepositTotal"),
  userDepositCount: document.querySelector("#userDepositCount"),
  withdrawTotal: document.querySelector("#withdrawTotal"),
  withdrawCount: document.querySelector("#withdrawCount"),
};

init();

function init() {
  const saved = readSettings();
  els.dataSource.value = saved.dataSource || "rpc";
  els.rpcUrl.value = saved.rpcUrl || DEFAULT_RPC;
  if (saved.apiKey) els.apiKey.value = saved.apiKey;
  if (saved.days) els.days.value = saved.days;
  if (saved.targetAddress) els.targetAddress.value = saved.targetAddress;
  if (saved.tokenAddress) els.tokenAddress.value = saved.tokenAddress;
  els.refreshBtn.addEventListener("click", loadData);
}

async function loadData() {
  const settings = getSettings();
  if (settings.dataSource === "etherscan" && !settings.apiKey) {
    setStatus("请先输入 Etherscan V2 API Key。", true);
    return;
  }
  if (settings.dataSource === "rpc" && !settings.rpcUrl) {
    setStatus("请先输入 BSC RPC 地址。", true);
    return;
  }

  saveSettings(settings);
  setLoading(true);
  const startedAt = Date.now();

  try {
    const { transfers, txMap } =
      settings.dataSource === "etherscan" ? await loadFromEtherscan(settings) : await loadFromRpc(settings);

    const report = buildReport(transfers, txMap, settings);
    render(report);

    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    setStatus(`完成：统计到 ${report.events.length} 条已分类 USDT 记录，用时 ${seconds}s。`);
    els.updatedAt.textContent = `北京时间 ${formatDateTime(new Date())}`;
  } catch (error) {
    console.error(error);
    const message = String(error.message || "");
    if (/free api access is not supported/i.test(message)) {
      setStatus("Etherscan 免费 API 不支持 BSC，请切换到免费 RPC，或升级 Etherscan 付费套餐。", true);
    } else {
      setStatus(message || "查询失败，请检查配置或稍后重试。", true);
    }
  } finally {
    setLoading(false);
  }
}

async function loadFromEtherscan(settings) {
  setStatus("正在通过 Etherscan V2 读取 BSC USDT 转账事件...");
  const transfers = await fetchTokenTransfersApi(settings);
  setStatus(`已读取 ${transfers.length} 条 USDT 转账，正在读取合约调用...`);
  const txMap = await fetchContractTransactionMapApi(settings, transfers);
  return { transfers, txMap };
}

async function loadFromRpc(settings) {
  setStatus("正在用免费 RPC 定位统计周期对应的 BSC 区块...");
  const startTime = Math.floor(reportWindowStart(settings.days).getTime() / 1000);
  const endTime = Math.floor(Date.now() / 1000);
  const { startBlock, endBlock } = await resolveBlockRange(startTime, endTime, settings);

  setStatus(`正在读取 USDT Transfer 日志：区块 ${startBlock.toLocaleString()} - ${endBlock.toLocaleString()}...`);
  const transfers = await fetchTokenTransfersRpc(settings, startBlock, endBlock);

  setStatus(`已读取 ${transfers.length} 条 USDT 转账，正在补齐区块时间...`);
  await attachBlockTimes(transfers, settings);

  setStatus(`已读取 ${transfers.length} 条 USDT 转账，正在解析交易方法...`);
  const txMap = await fetchTransactionInputsRpc(transfers, settings);
  return { transfers, txMap };
}

function getSettings() {
  return {
    dataSource: els.dataSource.value,
    rpcUrl: els.rpcUrl.value.trim(),
    apiKey: els.apiKey.value.trim(),
    days: clamp(Number(els.days.value || 14), 1, 90),
    targetAddress: els.targetAddress.value.trim(),
    tokenAddress: els.tokenAddress.value.trim(),
  };
}

function readSettings() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveSettings(settings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

async function fetchTokenTransfersApi(settings) {
  const earliest = Math.floor(reportWindowStart(settings.days).getTime() / 1000);
  const all = [];
  const offset = 1000;

  for (let page = 1; page <= 10; page += 1) {
    const result = await etherscan({
      module: "account",
      action: "tokentx",
      contractaddress: settings.tokenAddress,
      address: settings.targetAddress,
      page,
      offset,
      startblock: 0,
      endblock: 999999999,
      sort: "desc",
      apikey: settings.apiKey,
    });

    const rows = Array.isArray(result) ? result : [];
    all.push(...rows);
    const reachedEarliest = rows.some((row) => Number(row.timeStamp) < earliest);
    if (rows.length < offset || reachedEarliest) break;
  }

  return all.filter((row) => Number(row.timeStamp) >= earliest);
}

async function fetchContractTransactionMapApi(settings, transfers) {
  const earliest = Math.floor(reportWindowStart(settings.days).getTime() / 1000);
  const txMap = new Map();
  const offset = 1000;

  for (let page = 1; page <= 10; page += 1) {
    const result = await etherscan({
      module: "account",
      action: "txlist",
      address: settings.targetAddress,
      startblock: 0,
      endblock: 999999999,
      page,
      offset,
      sort: "desc",
      apikey: settings.apiKey,
    });

    const rows = Array.isArray(result) ? result : [];
    rows.forEach((tx) => txMap.set(tx.hash.toLowerCase(), tx));
    const reachedEarliest = rows.some((row) => Number(row.timeStamp) < earliest);
    if (rows.length < offset || reachedEarliest) break;
  }

  const missing = transfers.filter((row) => !txMap.has(row.hash.toLowerCase()));
  if (missing.length) {
    setStatus(`合约调用列表缺少 ${missing.length} 条，正在逐笔补齐...`);
    const fallbackMap = await fetchMissingTransactionsApi(missing, settings);
    fallbackMap.forEach((tx, hash) => txMap.set(hash, tx));
  }

  return txMap;
}

async function fetchMissingTransactionsApi(transfers, settings) {
  const cache = readCache(TX_CACHE_KEY);
  const hashes = Array.from(new Set(transfers.map((row) => row.hash.toLowerCase())));
  const missing = hashes.filter((hash) => !cache[hash]);

  let completed = 0;
  const queue = [...missing];
  const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
    while (queue.length) {
      const hash = queue.shift();
      cache[hash] = await fetchTransactionByHashApi(hash, settings.apiKey);
      completed += 1;
      if (completed % 20 === 0 || completed === missing.length) {
        setStatus(`正在逐笔补齐交易方法：${completed}/${missing.length}`);
      }
      await sleep(260);
    }
  });

  await Promise.all(workers);
  writeCache(TX_CACHE_KEY, cache, 8000);
  return new Map(hashes.map((hash) => [hash, cache[hash]]));
}

async function fetchTransactionByHashApi(hash, apiKey) {
  const result = await etherscan({
    module: "proxy",
    action: "eth_getTransactionByHash",
    txhash: hash,
    apikey: apiKey,
  });
  return { hash, input: result?.input || "", to: result?.to || "", from: result?.from || "" };
}

async function etherscan(params) {
  const url = new URL(ETHERSCAN_V2_API);
  url.searchParams.set("chainid", BSC_CHAIN_ID);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));

  const response = await fetch(url);
  if (!response.ok) throw new Error(`Etherscan V2 请求失败：HTTP ${response.status}`);

  const data = await response.json();
  if (data.status === "0" && data.message !== "No transactions found") {
    throw new Error(data.result || data.message || "Etherscan V2 返回错误");
  }
  return data.message === "No transactions found" ? [] : data.result;
}

async function resolveBlockRange(startTime, endTime, settings) {
  const latestBlock = hexToNumber(await rpc(settings, "eth_blockNumber", []));
  const endBlock = Math.min(latestBlock, await findFirstBlockAtOrAfter(endTime, latestBlock, settings));
  const startBlock = await findFirstBlockAtOrAfter(startTime, latestBlock, settings);
  return { startBlock, endBlock };
}

async function findFirstBlockAtOrAfter(timestamp, latestBlock, settings) {
  let low = 0;
  let high = latestBlock;

  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const blockTime = await getBlockTimestamp(mid, settings);
    if (blockTime < timestamp) low = mid + 1;
    else high = mid;
  }

  return low;
}

async function fetchTokenTransfersRpc(settings, startBlock, endBlock) {
  const targetTopic = addressToTopic(settings.targetAddress);
  const incoming = await fetchLogsByChunks(settings, startBlock, endBlock, [TRANSFER_TOPIC, null, targetTopic]);
  const outgoing = await fetchLogsByChunks(settings, startBlock, endBlock, [TRANSFER_TOPIC, targetTopic, null]);
  const byId = new Map();

  [...incoming, ...outgoing].forEach((log) => {
    byId.set(`${log.transactionHash.toLowerCase()}-${hexToNumber(log.logIndex)}`, parseTransferLog(log));
  });

  return Array.from(byId.values()).sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
}

async function fetchLogsByChunks(settings, startBlock, endBlock, topics) {
  const logs = [];
  let scanned = 0;
  const total = Math.max(1, endBlock - startBlock + 1);

  for (let from = startBlock; from <= endBlock; from += LOG_CHUNK_SIZE + 1) {
    const to = Math.min(from + LOG_CHUNK_SIZE, endBlock);
    const chunkLogs = await rpc(settings, "eth_getLogs", [
      {
        address: settings.tokenAddress,
        fromBlock: numberToHex(from),
        toBlock: numberToHex(to),
        topics,
      },
    ]);
    logs.push(...chunkLogs);
    scanned += to - from + 1;
    setStatus(`正在读取 USDT Transfer 日志：${Math.min(100, Math.round((scanned / total) * 100))}%`);
    await sleep(120);
  }

  return logs;
}

function parseTransferLog(log) {
  return {
    hash: log.transactionHash,
    blockNumber: hexToNumber(log.blockNumber),
    logIndex: hexToNumber(log.logIndex),
    from: topicToAddress(log.topics[1]),
    to: topicToAddress(log.topics[2]),
    value: BigInt(log.data).toString(),
    tokenDecimal: TOKEN_DECIMALS,
    timeStamp: 0,
  };
}

async function attachBlockTimes(transfers, settings) {
  const uniqueBlocks = Array.from(new Set(transfers.map((row) => row.blockNumber)));
  let completed = 0;
  const queue = [...uniqueBlocks];
  const blockTimes = new Map();

  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length) {
      const blockNumber = queue.shift();
      blockTimes.set(blockNumber, await getBlockTimestamp(blockNumber, settings));
      completed += 1;
      if (completed % 50 === 0 || completed === uniqueBlocks.length) {
        setStatus(`正在补齐区块时间：${completed}/${uniqueBlocks.length}`);
      }
      await sleep(80);
    }
  });

  await Promise.all(workers);
  transfers.forEach((row) => {
    row.timeStamp = blockTimes.get(row.blockNumber);
  });
}

async function fetchTransactionInputsRpc(transfers, settings) {
  const cache = readCache(TX_CACHE_KEY);
  const hashes = Array.from(new Set(transfers.map((row) => row.hash.toLowerCase())));
  const missing = hashes.filter((hash) => !cache[hash]);

  let completed = 0;
  const queue = [...missing];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const hash = queue.shift();
      const tx = await rpc(settings, "eth_getTransactionByHash", [hash]);
      cache[hash] = { hash, input: tx?.input || "", to: tx?.to || "", from: tx?.from || "" };
      completed += 1;
      if (completed % 25 === 0 || completed === missing.length) {
        setStatus(`正在解析交易方法：${completed}/${missing.length}`);
      }
      await sleep(120);
    }
  });

  await Promise.all(workers);
  writeCache(TX_CACHE_KEY, cache, 8000);
  return new Map(hashes.map((hash) => [hash, cache[hash]]));
}

async function getBlockTimestamp(blockNumber, settings) {
  const cache = readCache(BLOCK_CACHE_KEY);
  const key = String(blockNumber);
  if (cache[key]) return cache[key];

  const block = await rpc(settings, "eth_getBlockByNumber", [numberToHex(blockNumber), false]);
  const timestamp = hexToNumber(block.timestamp);
  cache[key] = timestamp;
  writeCache(BLOCK_CACHE_KEY, cache, 12000);
  return timestamp;
}

async function rpc(settings, method, params) {
  const response = await fetch(settings.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });

  if (!response.ok) throw new Error(`RPC 请求失败：HTTP ${response.status}`);
  const data = await response.json();
  if (data.error) {
    const message = data.error.message || "RPC 返回错误";
    if (/range|limit|too many|exceed/i.test(message) && method === "eth_getLogs") {
      throw new Error(`RPC 日志范围限制：${message}。请换一个节点，或把统计天数调小。`);
    }
    throw new Error(message);
  }
  return data.result;
}

function readCache(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "{}");
  } catch {
    return {};
  }
}

function writeCache(key, cache, maxEntries) {
  const entries = Object.entries(cache).slice(-maxEntries);
  localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
}

function buildReport(transfers, txMap, settings) {
  const target = settings.targetAddress.toLowerCase();
  const events = [];
  const daily = new Map();

  transfers.forEach((row) => {
    const tx = txMap.get(row.hash.toLowerCase());
    const method = normalizeMethod(tx, row);
    const direction = row.to.toLowerCase() === target ? "in" : row.from.toLowerCase() === target ? "out" : null;
    if (!direction) return;

    const kind = classify(direction, method);
    if (!kind) return;

    const amount = Number(row.value) / 10 ** Number(row.tokenDecimal || TOKEN_DECIMALS);
    const time = new Date(Number(row.timeStamp) * 1000);
    const periodKey = periodDateKey(time);

    if (!daily.has(periodKey)) daily.set(periodKey, emptyDay(periodKey));
    const day = daily.get(periodKey);
    day[kind].amount += amount;
    day[kind].count += 1;

    events.push({ hash: row.hash, kind, amount, time, method, from: row.from, to: row.to });
  });

  const days = Array.from(daily.values())
    .sort((a, b) => b.sortTime - a.sortTime)
    .map((day) => ({ ...day, net: day.official.amount + day.userDeposit.amount - day.withdraw.amount }));

  return {
    days,
    events: events.sort((a, b) => b.time - a.time),
    totals: days.reduce(
      (acc, day) => {
        ["official", "userDeposit", "withdraw"].forEach((key) => {
          acc[key].amount += day[key].amount;
          acc[key].count += day[key].count;
        });
        return acc;
      },
      {
        official: { amount: 0, count: 0 },
        userDeposit: { amount: 0, count: 0 },
        withdraw: { amount: 0, count: 0 },
      },
    ),
  };
}

function normalizeMethod(tx, row) {
  const input = (tx?.input || row.input || "").toLowerCase();
  const methodId = (tx?.methodId || row.methodId || "").toLowerCase();
  const functionName = (tx?.functionName || row.functionName || "").toLowerCase();
  const compactName = functionName.replace(/\s+/g, "");

  if (compactName.includes("withdrawtoken")) return "withdrawtoken";
  if (functionName.includes("transfer")) return "transfer";
  if (methodId) return methodId;
  if (input && input !== "0x") return input.slice(0, 10);
  return "";
}

function classify(direction, method) {
  if (direction === "in" && USER_DEPOSIT_METHODS.has(method)) return "userDeposit";
  if (direction === "in" && OFFICIAL_DEPOSIT_METHODS.has(method)) return "official";
  if (direction === "out" && WITHDRAW_METHODS.has(method)) return "withdraw";
  return null;
}

function emptyDay(periodKey) {
  return {
    periodKey,
    label: periodLabel(periodKey),
    sortTime: new Date(`${periodKey}T10:00:00Z`).getTime(),
    official: { amount: 0, count: 0 },
    userDeposit: { amount: 0, count: 0 },
    withdraw: { amount: 0, count: 0 },
  };
}

function periodDateKey(date) {
  const beijing = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  if (beijing.getUTCHours() >= 18) beijing.setUTCDate(beijing.getUTCDate() + 1);
  return beijing.toISOString().slice(0, 10);
}

function periodLabel(periodKey) {
  const end = new Date(`${periodKey}T10:00:00Z`);
  const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
  return `${formatMonthDay(start)} 18:00 - ${formatMonthDay(end)} 18:00`;
}

function reportWindowStart(days) {
  const end = new Date(`${periodDateKey(new Date())}T10:00:00Z`);
  return new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
}

function render(report) {
  renderTotals(report.totals);
  renderTable(report.days);
  renderRecent(report.events.slice(0, 30));
}

function renderTotals(totals) {
  els.officialTotal.textContent = formatNumber(totals.official.amount);
  els.officialCount.textContent = `${totals.official.count} 笔`;
  els.userDepositTotal.textContent = formatNumber(totals.userDeposit.amount);
  els.userDepositCount.textContent = `${totals.userDeposit.count} 笔`;
  els.withdrawTotal.textContent = formatNumber(totals.withdraw.amount);
  els.withdrawCount.textContent = `${totals.withdraw.count} 笔`;
}

function renderTable(days) {
  if (!days.length) {
    els.dailyRows.innerHTML = `<tr><td colspan="8" class="empty">未匹配到符合方法规则的 USDT 记录</td></tr>`;
    return;
  }

  els.dailyRows.innerHTML = days
    .map(
      (day) => `
        <tr>
          <td>${day.label}</td>
          <td>${formatNumber(day.official.amount)}</td>
          <td>${day.official.count}</td>
          <td>${formatNumber(day.userDeposit.amount)}</td>
          <td>${day.userDeposit.count}</td>
          <td>${formatNumber(day.withdraw.amount)}</td>
          <td>${day.withdraw.count}</td>
          <td class="${day.net >= 0 ? "positive" : "negative"}">${formatSigned(day.net)}</td>
        </tr>
      `,
    )
    .join("");
}

function renderRecent(events) {
  if (!events.length) {
    els.recentTx.textContent = "未匹配到符合方法规则的交易。";
    return;
  }

  els.recentTx.innerHTML = events
    .map(
      (event) => `
        <div class="tx-item">
          <span class="tx-kind">${kindName(event.kind)}</span>
          <a class="tx-hash" href="https://bscscan.com/tx/${event.hash}" target="_blank" rel="noreferrer">${event.hash}</a>
          <span class="tx-value">${formatNumber(event.amount)}</span>
        </div>
      `,
    )
    .join("");
}

function kindName(kind) {
  return { official: "官方充值", userDeposit: "用户充值", withdraw: "用户提现" }[kind];
}

function addressToTopic(address) {
  return `0x${address.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
}

function topicToAddress(topic) {
  return `0x${topic.slice(-40)}`;
}

function hexToNumber(hex) {
  return Number.parseInt(hex, 16);
}

function numberToHex(value) {
  return `0x${value.toString(16)}`;
}

function setStatus(message, isError = false) {
  els.statusText.textContent = message;
  els.statusText.style.color = isError ? "var(--red)" : "var(--muted)";
}

function setLoading(isLoading) {
  els.refreshBtn.disabled = isLoading;
  els.refreshBtn.textContent = isLoading ? "查询中..." : "刷新数据";
}

function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

function formatSigned(value) {
  return `${value > 0 ? "+" : ""}${formatNumber(value)}`;
}

function formatMonthDay(date) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function formatDateTime(date) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
