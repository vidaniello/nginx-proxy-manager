/**
 * Regression tests: when the container starts, configs from an older version are generated again
 * even if nginx rejects the current ones, and a host nginx refuses doesn't take the others down.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it, mock } from "node:test";

const emerg = (text) => `nginx: [emerg] ${text}\nnginx: configuration file /etc/nginx/nginx.conf test failed`;
const inFile = (type, id) => emerg(`unknown directive "x" in /data/nginx/${type}/${id}.conf:12`);
const MARKER = "/data/nginx/.generated-by";

describe("nginx startup", () => {
	let startup;
	let nginx;
	let models;
	let files;
	let rows;
	let generated;
	let patches;
	let broken; // file => nginx error while that file exists
	let failing; // "type/id" => error thrown by generateConfig

	before(async () => {
		// Only /data and /etc/nginx are faked, the app config reads /data/keys.json when it loads
		files = { "/data/keys.json": JSON.stringify({ key: "test", pub: "test" }) };
		const real = { ...fs };
		const fake = (file) => typeof file === "string" && /^\/(data|etc\/nginx)\//.test(file);
		mock.method(fs, "existsSync", (file) => (fake(file) ? file in files : real.existsSync(file)));
		mock.method(fs, "readFileSync", (file, ...rest) => {
			if (!fake(file)) return real.readFileSync(file, ...rest);
			if (file in files) return files[file];
			throw new Error(`ENOENT: ${file}`);
		});
		mock.method(fs, "writeFileSync", (file, data) => {
			files[file] = data;
		});
		mock.method(fs, "renameSync", (from, to) => {
			files[to] = files[from];
			delete files[from];
		});
		mock.method(fs, "rmSync", (file) => {
			delete files[file];
		});
		mock.method(fs, "readdirSync", (dir) =>
			Object.keys(files)
				.filter((file) => file.startsWith(`${dir}/`))
				.map((file) => file.slice(dir.length + 1)),
		);

		startup = (await import("../internal/nginx-startup.js")).default;
		nginx = (await import("../internal/nginx.js")).default;
		models = {
			proxy_host: (await import("../models/proxy_host.js")).default,
			redirection_host: (await import("../models/redirection_host.js")).default,
			dead_host: (await import("../models/dead_host.js")).default,
			stream: (await import("../models/stream.js")).default,
		};

		for (const [type, model] of Object.entries(models)) {
			mock.method(model, "query", () => {
				let id;
				const query = {
					select: () => query,
					where: (column, value) => {
						if (column === "id") id = value;
						return query;
					},
					andWhere: () => query,
					withGraphFetched: async () => rows[type] || [],
					first: async () => rows[type].find((row) => row.id === id),
					patch: async ({ meta }) => {
						patches[`${type}/${id}`] = meta;
					},
				};
				return query;
			});
		}
		mock.method(nginx, "generateConfig", async (type, host) => {
			const key = `${type}/${host.id}`;
			if (failing[key]) throw failing[key];
			generated.push(key);
			files[`/data/nginx/${key}.conf`] = "new";
		});
		mock.method(nginx, "test", async () => {
			const file = Object.keys(broken).find((name) => name in files);
			if (file) throw new Error(broken[file]);
		});
		mock.method(nginx, "reload", async () => {});
	});

	after(() => mock.restoreAll());

	beforeEach(() => {
		files = {
			"/data/nginx/proxy_host/1.conf": "old",
			"/data/nginx/proxy_host/2.conf": "old",
			"/data/nginx/stream/1.conf": "old",
		};
		rows = {
			proxy_host: [
				{ id: 1, meta: { nginx_online: true } },
				{ id: 2, meta: { nginx_online: true, other: "kept" } },
			],
			stream: [{ id: 1, meta: { nginx_online: true } }],
		};
		generated = [];
		patches = {};
		broken = {};
		failing = {};
		nginx.reload.mock.resetCalls();
	});

	it("generates every host once per version, without needing a valid config first", async () => {
		await startup.run();
		assert.deepEqual(generated, ["proxy_host/1", "proxy_host/2", "stream/1"]);
		assert.equal(files[MARKER], startup.getFingerprint());
		assert.equal(nginx.reload.mock.callCount(), 1);
		assert.deepEqual(patches, {});

		generated = [];
		await startup.run();
		assert.deepEqual(generated, []);
		assert.equal(nginx.reload.mock.callCount(), 1);
	});

	it("excludes only the hosts nginx refuses and reports them", async () => {
		broken = {
			"/data/nginx/proxy_host/2.conf": inFile("proxy_host", 2),
			"/data/nginx/stream/1.conf": inFile("stream", 1),
		};
		await startup.run();
		assert.ok("/data/nginx/proxy_host/1.conf" in files);
		assert.ok(!("/data/nginx/proxy_host/2.conf" in files));
		assert.ok("/data/nginx/proxy_host/2.conf.err" in files);
		assert.ok("/data/nginx/stream/1.conf.err" in files);
		assert.deepEqual(Object.keys(patches).sort(), ["proxy_host/2", "stream/1"]);
		assert.equal(patches["proxy_host/2"].nginx_online, false);
		assert.equal(patches["proxy_host/2"].other, "kept");
		assert.match(patches["proxy_host/2"].nginx_err, /unknown directive/);
	});

	it("tries an excluded host again at the next start", async () => {
		files[MARKER] = startup.getFingerprint();
		delete files["/data/nginx/proxy_host/2.conf"];
		files["/data/nginx/proxy_host/2.conf.err"] = "bad";
		rows.proxy_host[1].meta = { nginx_online: false, nginx_err: "bad" };
		await startup.run();
		assert.deepEqual(generated, ["proxy_host/2"]);
		assert.ok(!("/data/nginx/proxy_host/2.conf.err" in files));
		assert.deepEqual(patches, { "proxy_host/2": { nginx_online: true, nginx_err: null } });
	});

	it("excludes the hosts that use a certificate nginx can't load", async () => {
		files[MARKER] = startup.getFingerprint();
		const certificate = "/data/custom_ssl/npm-3/fullchain.pem";
		files["/data/nginx/proxy_host/2.conf"] = `ssl_certificate ${certificate};`;
		broken = {
			"/data/nginx/proxy_host/2.conf": emerg(`cannot load certificate "${certificate}": BIO_new_file() failed`),
		};
		await startup.run();
		assert.deepEqual(Object.keys(patches), ["proxy_host/2"]);
		assert.ok("/data/nginx/proxy_host/1.conf" in files);
	});

	it("leaves errors outside the hosts' own files alone", async () => {
		files[MARKER] = startup.getFingerprint();
		files["/data/nginx/custom/http.conf"] = "x";
		broken = { "/data/nginx/custom/http.conf": emerg('unknown directive "x" in /data/nginx/custom/http.conf:1') };
		const before = Object.keys(files);
		await startup.run();
		assert.deepEqual(Object.keys(files), before);
		assert.deepEqual(patches, {});
	});

	it("keeps going when a host can't be generated, and tries all again next time", async () => {
		failing = { "proxy_host/1": new Error("database is locked") };
		await startup.run();
		assert.deepEqual(generated, ["proxy_host/2", "stream/1"]);
		assert.equal(files["/data/nginx/proxy_host/1.conf"], "old");
		assert.ok(!(MARKER in files));
	});

	it("never stops the backend from starting", async () => {
		mock.method(startup, "renderHosts", async () => {
			throw new Error("boom");
		});
		await startup.run();
		startup.renderHosts.mock.restore();
	});
});
