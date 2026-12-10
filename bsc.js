"use strict";
const conf = require('ocore/conf.js');
const EvmChain = require('./evm-chain.js');
const { getProvider } = require("./evm/provider.js");
const { getAddressBlocks, getAddressesBlocks } = require("./sqd.js");

let bCreated = false;

class BSC extends EvmChain {

	constructor() {
		if (bCreated)
			throw Error("BSC class already created, must be a singleton");
		bCreated = true;
		
		const provider = getProvider('BSC');
		super('BSC', conf.bsc_factory_contract_addresses, conf.bsc_assistant_factory_contract_addresses, provider);
	}

	forget() {
		console.log(`removing ${this.getProvider().listenerCount()} listeners on ${this.network}`);
		this.getProvider().removeAllListeners();
		bCreated = false;
	}

	getNativeSymbol() {
		return 'BNB';
	}

	getMaxBlockRange() {
		return 200;
	}

	getStaticGasPrice() {
		return process.env.testnet ? 5 : 0; // in gwei
	}

	getCatchupInterval() {
		return 30 * 60 * 1000;
	}

	async getAddressBlocks(address, startblock, startts, endblock) {
		return await getAddressBlocks({ chainid: process.env.testnet ? 97 : 56, address, startblock, startts, endblock });
	}

	async getAddressesBlocks(addresses, startblock, startts, endblock, topics) {
		return await getAddressesBlocks({ chainid: process.env.testnet ? 97 : 56, addresses, topics, startblock, startts, endblock });
	}

}

module.exports = BSC;
