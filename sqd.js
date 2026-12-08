"use strict";
const fetch = require('node-fetch');
const mutex = require('ocore/mutex.js');
const { wait } = require('./utils.js');

const PORTAL_BASE_URL = 'https://portal.sqd.dev'; // free public Portal, see https://docs.sqd.dev
const MAX_CONSECUTIVE_RETRIES = 20;

// chainid -> SQD portal dataset slug, see https://docs.sqd.dev/en/data/networks/evm for the full list
const datasets = {
	1: 'ethereum-mainnet',
	56: 'binance-mainnet',
	97: 'binance-testnet',
	137: 'polygon-mainnet',
};

let last_req_ts = 0;
const streamCooldownUntil = {};

function isTransientSqdText(text) {
	return typeof text === 'string' && (text.includes('rate_limit_error') || text.includes('availability_error'));
}

// low-level fetch, serialized and rate-limited globally across portal.sqd.dev
async function portalRequest(url, options) {
	const unlock = await mutex.lock('sqd-portal');
	try {
		const timeout = 550; // the free public portal is rate-limited to 20 requests per 10 sec across all datasets per IP
		const passed = last_req_ts ? Date.now() - last_req_ts : Infinity;
		if (passed < timeout) {
			console.log(`will wait for ${timeout - passed} ms between sqd portal requests`);
			await wait(timeout - passed);
		}
		last_req_ts = Date.now();
		const response = await fetch(url, { timeout: 30000, ...options });
		const text = await response.text();
		return { ok: response.ok, status: response.status, headers: response.headers, text };
	}
	catch (e) {
		console.log(`request ${url} failed`, e);
		return { errMsg: e.message || String(e) };
	}
	finally {
		unlock();
	}
}

async function getBlockByTimestamp(dataset, ts, bRetryNotFound = false) {
	const url = `${PORTAL_BASE_URL}/datasets/${dataset}/timestamps/${ts}/block`;
	for (let retry_count = 0; ; ) {
		let res = await portalRequest(url);
		if (res.ok) {
			try {
				const { block_number } = JSON.parse(res.text);
				if (Number.isInteger(block_number))
					return block_number;
				res = { errMsg: `no block number from sqd dataset ${dataset} for ts ${ts}` };
			}
			catch (e) {
				res = { errMsg: `parse error: ${e.message || e}` };
			}
		}
		if (res.status === 404 && !bRetryNotFound)
			throw Error(`sqd dataset ${dataset} has no block at or after ts ${ts} yet`);
		if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 404 && !isTransientSqdText(res.text))
			throw Error(`sqd getBlockByTimestamp ${dataset} ${ts} failed: ${res.status} ${res.text}`);
		const reason = res.errMsg || `${res.status} ${res.text}`;
		if (++retry_count > MAX_CONSECUTIVE_RETRIES)
			throw Error(`sqd getBlockByTimestamp ${dataset} ${ts} failed after ${MAX_CONSECUTIVE_RETRIES} retries: ${reason}`);
		const retry_after = Math.max(res.headers ? parseInt(res.headers.get('retry-after')) || 0 : 0, Math.min(60, 5 * 2 ** (retry_count - 1)));
		console.log(`sqd getBlockByTimestamp ${dataset} ${ts} failed (${reason}), will retry in ${retry_after} sec (retry ${retry_count})`);
		await wait(retry_after * 1000);
	}
}

// streams the logs matching addresses (and optional topic0s) from fromBlock up to toBlock
// Uses /finalized-stream (rather than /stream) so that we never have to deal with reorgs (no parentBlockHash tracking needed),
// falling back per-dataset to /worker when /finalized-stream is overloaded.
async function getAddressesLogBlocks({ dataset, addresses, topics, fromBlock, toBlock }) {
	const blocksByLcAddr = {};
	for (const addr of addresses)
		blocksByLcAddr[addr.toLowerCase()] = new Set();
	const allowedTopics = topics && topics.length ? new Set(topics.map(t => t.toLowerCase())) : null;
	let cursor = fromBlock || 0;
	let retry_count = 0;
	const body = {
		type: 'evm',
		fields: {
			block: { number: true },
			log: { address: true, topics: true, transactionHash: true },
		},
		logs: [{ address: addresses, ...(topics && topics.length && { topic0: topics }) }],
	};
	while (toBlock === undefined || cursor <= toBlock) {
		const postOpts = {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...body, fromBlock: cursor, ...(toBlock !== undefined && { toBlock }) }),
		};
		const bSkipStream = Date.now() < (streamCooldownUntil[dataset] || 0);
		let res = null;
		let streamRes = null;
		let source;

		if (!bSkipStream) {
			source = 'finalized-stream';
			res = await portalRequest(`${PORTAL_BASE_URL}/datasets/${dataset}/finalized-stream`, postOpts);
			if (!res.ok && res.status && res.status !== 429 && (res.status === 529 || res.status === 503 || isTransientSqdText(res.text))) {
				const cooldownSec = Math.max(parseInt(res.headers.get('retry-after')) || 10, 5);
				streamCooldownUntil[dataset] = Date.now() + cooldownSec * 1000;
				console.log(`sqd finalized-stream ${dataset} overloaded (${res.status}), cooling down ${cooldownSec}s and falling back to worker`);
				streamRes = res;
				res = null;
			}
		}

		if (!res) {
			source = 'worker GET';
			const workerGet = await portalRequest(`${PORTAL_BASE_URL}/datasets/${dataset}/${cursor}/worker`);
			if (workerGet.ok && workerGet.status !== 204) {
				const workerUrl = workerGet.text.trim();
				if (workerUrl.startsWith(PORTAL_BASE_URL + '/datasets/')) {
					source = 'worker';
					res = await portalRequest(workerUrl, postOpts);
				}
				else
					res = { errMsg: `invalid sqd worker URL: ${workerUrl}` };
			}
			else
				res = workerGet;

			const bStaleWorker = source === 'worker' && (res.status === 404 || res.status === 410);
			if (res.status === 204 || (res.status === 503 && res.text.includes('no_workers')) || bStaleWorker) {
				streamCooldownUntil[dataset] = 0;
				if (bSkipStream) {
					console.log(`sqd ${source} ${dataset} at ${cursor} returned ${res.status}, cleared stream cooldown and retrying finalized-stream`);
					continue;
				}
				if (streamRes) {
					source = 'finalized-stream';
					res = streamRes;
				}
			}
		}

		if (res.status === 204) { // finalized-stream only: range is above the dataset's finalized head, nothing more to fetch
			console.log(`sqd finished ${dataset} (${source}) with 204 at cursor ${cursor} while toBlock=${toBlock}, no more blocks to fetch`);
			break;
		}
		if (res.ok) {
			try {
				const trimmed = res.text.trim();
				const blocks = !trimmed ? [] : trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split('\n').filter(Boolean).map(line => JSON.parse(line));
				let last_block = cursor - 1;
				for (const block of blocks) {
					const blockNum = block.header.number;
					if (!Number.isInteger(blockNum))
						throw Error('missing block number');
					// don't trust the server-side filter blindly: boundary blocks are always included even without a match,
					// and (block.logs || []) might in principle contain logs from other addresses or topics, so re-check both here
					if (Array.isArray(block.logs)) {
						for (const log of block.logs) {
							const set = log.address && blocksByLcAddr[log.address.toLowerCase()];
							if (set && (!allowedTopics || (log.topics && log.topics[0] && allowedTopics.has(log.topics[0].toLowerCase()))))
								set.add(blockNum);
						}
					}
					if (blockNum > last_block)
						last_block = blockNum;
				}
				if (last_block >= cursor) {
					cursor = last_block + 1;
					retry_count = 0;
					console.log(`sqd scan of ${addresses.length} address(es) on ${dataset} (${source}): ${blocks.length} blocks -> cursor ${cursor}`);
					continue;
				}
				res = { errMsg: `${source} returned ${blocks.length} blocks (cursor=${cursor})` };
			}
			catch (e) {
				res = { errMsg: `${source} parse error: ${e.message || e}` };
			}
		}
		else if (res.status >= 400 && res.status < 500 && res.status !== 429 && !isTransientSqdText(res.text)) {
			throw Error(`sqd ${source} ${dataset} from ${cursor} failed: ${res.status} ${res.text}`);
		}

		const reason = res.errMsg || `${source} ${res.status} ${res.text}`;
		// Only *consecutive* failures count against the cap (reset above on success), so a long scan that occasionally
		// hits congestion keeps making progress instead of blowing the whole scan and restarting from fromBlock again.
		if (++retry_count > MAX_CONSECUTIVE_RETRIES)
			throw Error(`too many consecutive retries on sqd dataset ${dataset} at cursor ${cursor}: ${reason}`);
		const retry_after = Math.max(res.headers ? parseInt(res.headers.get('retry-after')) || 0 : 0, Math.min(60, 5 * 2 ** (retry_count - 1)));
		console.log(`sqd ${dataset} at cursor ${cursor} failed (${reason}), will wait ${retry_after} sec (consecutive retry ${retry_count})`);
		await wait(retry_after * 1000);
	}
	return { blocksByLcAddr, nextBlock: cursor };
}

async function getAddressesBlocks({ dataset, chainid, addresses, topics, startblock, startts, endblock }) {
	dataset = dataset || datasets[chainid];
	if (!dataset)
		throw Error(`no sqd dataset known for chain ${chainid}`);
	if (addresses.length === 0)
		return { blocksByAddress: {}, nextBlock: startblock || 0 };
	if (startts && !startblock)
		startblock = await getBlockByTimestamp(dataset, startts, true);
	// don't chase the last few minutes before the live head: there, /finalized-stream batches collapse to
	// just 1-3 blocks per request (vs thousands further back), so an open-ended scan can crawl for a very
	// long time without ever finishing. Only apply this fallback margin if the caller didn't already give us
	// an explicit endblock (e.g. evm-chain.js's top_available_block) - that's a well-defined, usually much
	// closer target, and capping it further here would silently leave an unscanned gap before it.
	let toBlock = endblock;
	if (toBlock === undefined) {
		const now = Math.floor(Date.now() / 1000);
		try {
			toBlock = await getBlockByTimestamp(dataset, now);
		}
		catch (e) {
			console.log(`sqd couldn't resolve a recent toBlock for dataset ${dataset}, will scan unbounded`, e);
		}
	}
	const { blocksByLcAddr, nextBlock } = await getAddressesLogBlocks({ dataset, addresses, topics, fromBlock: startblock, toBlock });
	const blocksByAddress = {};
	for (const addr of addresses) {
		let blocks = Array.from(blocksByLcAddr[addr.toLowerCase()]);
		if (startblock)
			blocks = blocks.filter(b => b >= startblock);
		blocks.sort((a, b) => a - b);
		blocksByAddress[addr] = blocks;
		if (blocks.length > 0)
			console.log(`sqd history for ${addr} on ${dataset}: ${blocks.join(',')}`);
	}
	return { blocksByAddress, nextBlock };
}

async function getAddressBlocks({ dataset, chainid, address, startblock, startts, endblock }) {
	const { blocksByAddress } = await getAddressesBlocks({ dataset, chainid, addresses: [address], startblock, startts, endblock });
	return blocksByAddress[address];
}

async function test() {
	const blocks = await getAddressBlocks({ chainid: 56, address: '0x91C79A253481bAa22E7E481f6509E70e5E6A883F' });
	console.log(blocks);
	process.exit();
}
//test();

exports.getAddressBlocks = getAddressBlocks;
exports.getAddressesBlocks = getAddressesBlocks;
