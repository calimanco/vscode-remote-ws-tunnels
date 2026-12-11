'use strict';

module.exports = class CustomDriver {
	constructor(options) {
		this.options = options;
		this.kind = 'custom-test';
		this.section = options;
	}

	async resolve(target) {
		return {
			uri: `custom://${target}`,
			name: target,
			address: '127.0.0.1',
			describe() {
				return { target, kind: 'custom-test' };
			},
			async exec() {
				return { exitCode: 0, stdout: '', stderr: '' };
			},
		};
	}

	async connect(uri) {
		return { uri, address: '127.0.0.1' };
	}
};
