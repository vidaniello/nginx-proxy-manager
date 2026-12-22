/**
 * Regression tests: a stopped container must not stop nginx from starting, so upstream names are
 * resolved while nginx runs, without changing what the upstream or the client sees.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { canResolveAtRuntime, locationUpstream, streamUpstream } from "../lib/nginx-upstream.js";
import utils from "../lib/utils.js";

const RESOLVERS = "/etc/nginx/conf.d/include/resolvers.conf";
let files;

const render = async (template, context) => {
	const source = fs.readFileSync(new URL(`../templates/${template}`, import.meta.url), { encoding: "utf8" });
	const config = await utils.getRenderEngine().parseAndRender(source, context);
	return config.replace(/^\s*#.*$/gm, "").replace(/\s+/g, " ");
};

const location = (values) => ({
	path: "/auth",
	forward_scheme: "http",
	forward_host: "keycloak",
	forward_port: 8080,
	forward_path: "",
	advanced_config: "",
	access_list_id: 0,
	...values,
});

const renderLocation = async (values, server_config = "") => {
	const loc = location(values);
	const context = { ...loc, ...locationUpstream(loc, { name: "up_1", server_config }) };
	return {
		block: await render("_location_upstream.conf", context),
		config: await render("_location.conf", context),
	};
};

describe("nginx upstreams", () => {
	before(() => {
		const realRead = fs.readFileSync;
		mock.method(fs, "readFileSync", (file, ...rest) => {
			if (typeof file === "string" && /^\/(etc|data)\//.test(file)) {
				if (file in files) return files[file];
				throw new Error(`ENOENT: ${file}`);
			}
			return realRead(file, ...rest);
		});
	});

	after(() => mock.restoreAll());

	beforeEach(() => {
		files = {
			[RESOLVERS]: "resolver 127.0.0.11 valid=10s;\n",
			"/etc/hosts": "127.0.0.1\tlocalhost\n172.17.0.1 host.docker.internal gateway # docker\n",
		};
	});

	it("resolves container and DNS names at runtime", () => {
		for (const host of ["keycloak", "prod-gitlab", "my_app", "app.example.com", "app.example.com."]) {
			assert.equal(canResolveAtRuntime(host), true, host);
		}
	});

	it("leaves everything else to nginx", () => {
		for (const host of ["10.0.0.1", "::1", "[::1]", "$upstream", "a.com/x", "a;b", 'a"b', "", undefined]) {
			assert.equal(canResolveAtRuntime(host), false, String(host));
		}
	});

	it("leaves names from /etc/hosts to the system, nginx's resolver can't see them", () => {
		for (const host of ["localhost", "host.docker.internal", "Gateway"]) {
			assert.equal(canResolveAtRuntime(host), false, host);
		}
		assert.equal(canResolveAtRuntime("docker"), true);
	});

	it("keeps literal names when there is no resolver", async () => {
		delete files[RESOLVERS];
		const { block, config } = await renderLocation({});
		assert.equal(block.trim(), "");
		assert.match(config, /proxy_pass http:\/\/keycloak:8080;/);
		assert.doesNotMatch(config, /proxy_redirect|set \$location_server/);
	});

	it("location without a path uses a variable, set before the advanced config", async () => {
		const { block, config } = await renderLocation({ advanced_config: "rewrite ^/auth/(.*) /$1 break;" });
		assert.equal(block.trim(), "");
		assert.match(config, /location \/auth \{ set \$location_server "keycloak"; rewrite /);
		assert.match(config, /proxy_pass http:\/\/\$location_server:8080; proxy_redirect http:\/\/keycloak:8080\/ \/;/);
	});

	it("location with a path uses an upstream block, which keeps the path replacement", async () => {
		const { block, config } = await renderLocation({ path: "^~ /foo", forward_path: "/bar" });
		assert.match(block, /upstream up_1 \{ zone up_1 64k; server keycloak:8080 resolve; keepalive 0; \}/);
		assert.match(config, /proxy_pass http:\/\/up_1\/bar; proxy_ssl_name keycloak;/);
		assert.match(config, /proxy_redirect http:\/\/keycloak:8080\/bar \/foo;/);
	});

	it("keeps a path that nginx would reject or already resolves at runtime", async () => {
		for (const values of [
			{ path: "~ ^/foo", forward_path: "/bar" },
			{ path: "/foo", forward_path: "/$arg_x" },
			{ path: "/foo", forward_path: "?x=1" },
		]) {
			const { block, config } = await renderLocation(values);
			assert.equal(block.trim(), "");
			assert.ok(config.includes(`proxy_pass http://keycloak:8080${values.forward_path};`), config);
		}
	});

	it("doesn't add directives that the custom config already has", async () => {
		for (const [values, server] of [
			[{ advanced_config: "proxy_redirect off;\nproxy_ssl_name x;" }, ""],
			[{}, "proxy_redirect off;"],
		]) {
			const { config } = await renderLocation({ forward_path: "/bar", ...values }, server);
			assert.doesNotMatch(config, /proxy_redirect http/);
		}
		const { config } = await renderLocation({ forward_path: "/bar", advanced_config: "proxy_ssl_name x;" });
		assert.equal(config.match(/proxy_ssl_name/g).length, 1);
		files["/data/nginx/custom/server_proxy.conf"] = "proxy_redirect off;";
		assert.doesNotMatch((await renderLocation({})).config, /proxy_redirect/);
	});

	describe("streams", () => {
		const renderStream = (host) =>
			render("stream.conf", {
				enabled: true,
				id: 1,
				incoming_port: 22,
				forwarding_host: host,
				forwarding_port: 2222,
				tcp_forwarding: true,
				udp_forwarding: true,
				...streamUpstream(host),
			});

		it("resolves names at runtime for TCP and UDP, with the system's resolver", async () => {
			const config = await renderStream("prod-gitlab");
			const expected =
				/include conf\.d\/include\/resolvers\[\.\]conf; set \$stream_server "prod-gitlab"; proxy_pass \$stream_server:2222;/g;
			assert.equal(config.match(expected)?.length, 2);
		});

		it("keeps addresses literal", async () => {
			const config = await renderStream("10.0.0.1");
			assert.equal(config.match(/proxy_pass 10\.0\.0\.1:2222;/g)?.length, 2);
			assert.doesNotMatch(config, /resolvers/);
		});

		it("doesn't repeat a resolver from the custom config", async () => {
			files["/data/nginx/custom/server_stream.conf"] = "resolver 1.1.1.1;";
			const config = await renderStream("prod-gitlab");
			assert.doesNotMatch(config, /resolvers/);
			assert.match(config, /\$stream_server:2222/);
		});
	});
});
