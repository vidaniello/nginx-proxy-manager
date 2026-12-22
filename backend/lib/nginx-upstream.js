import fs from "node:fs";
import net from "node:net";

/**
 * Decides how an upstream address is written into nginx config.
 *
 * nginx looks up a literal host name in proxy_pass when it loads its config and refuses to start
 * when the lookup fails, so one stopped container takes every site down. Names that nginx can
 * look up later, through its resolver, are rendered so that they are resolved while running.
 */

// Written at container start from /etc/resolv.conf, unless DISABLE_RESOLVER is set
const RESOLVERS_FILE = "/etc/nginx/conf.d/include/resolvers.conf";
const HOSTS_FILE = "/etc/hosts";
const CUSTOM_DIR = "/data/nginx/custom";

const HOST_NAME = /^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?\.?$/i;

const readFile = (file) => {
	try {
		return fs.readFileSync(file, { encoding: "utf8" });
	} catch {
		return "";
	}
};

const hasDirective = (config, name) => new RegExp(String.raw`(?:^|[\s;{}])${name}\s`).test(config || "");

export const hasResolver = () => hasDirective(readFile(RESOLVERS_FILE), "resolver");

/**
 * nginx's resolver only does DNS. Names listed in /etc/hosts (docker's extra_hosts, localhost)
 * have to be looked up by the system when the config is loaded, which can't fail for them.
 *
 * @param   {String}  name
 * @returns {Boolean}
 */
const isInHostsFile = (name) => {
	const wanted = name.toLowerCase();
	return readFile(HOSTS_FILE)
		.split("\n")
		.some((line) => line.replace(/#.*/, "").toLowerCase().trim().split(/\s+/).slice(1).includes(wanted));
};

/**
 * @param   {String}  host
 * @returns {Boolean}
 */
export const canResolveAtRuntime = (host) =>
	typeof host === "string" && HOST_NAME.test(host) && net.isIP(host) === 0 && hasResolver() && !isInHostsFile(host);

/**
 * @param   {String}  host
 * @returns {Object}  template values for stream.conf
 */
export const streamUpstream = (host) => {
	const custom = ["server_stream", "server_stream_tcp", "server_stream_udp"]
		.map((name) => readFile(`${CUSTOM_DIR}/${name}.conf`))
		.join("\n");

	return {
		resolve_at_runtime: canResolveAtRuntime(host),
		// A second resolver directive in the same block is an error
		include_resolver: !hasDirective(custom, "resolver"),
	};
};

/**
 * With a variable in proxy_pass nginx no longer replaces the location's path with forward_path
 * and no longer has a default proxy_redirect. So a location with a path uses an upstream block
 * instead, and both get the proxy_redirect that nginx would have used for the literal address.
 *
 * @param   {Object}  location        forward_host without a path
 * @param   {Object}  options
 * @param   {String}  options.name    unique name for the upstream block
 * @param   {String}  [options.server_config]  the host's advanced config
 * @returns {Object}  template values for _location.conf and _location_upstream.conf
 */
export const locationUpstream = (location, { name, server_config }) => {
	const literal = { upstream_mode: "literal" };
	const uri = location.forward_path || "";

	if (!canResolveAtRuntime(location.forward_host)) {
		return literal;
	}

	const address = `${location.forward_scheme}://${location.forward_host}:${location.forward_port}`;
	const result = { upstream_mode: "variable", redirect_from: `${address}/`, redirect_to: "/" };

	if (uri) {
		const [, modifier, path] = location.path.match(/^(\^~|~\*?|=|)\s*(.*)$/s);
		// nginx rejects a path in proxy_pass for regex and named locations, and already resolves at
		// runtime when it contains a variable. Leave those exactly as they are.
		if (modifier.startsWith("~") || path.startsWith("@") || !uri.startsWith("/") || `${uri}${path}`.includes("$")) {
			return literal;
		}
		result.upstream_mode = "block";
		result.upstream_name = name;
		result.redirect_from = `${address}${uri}`;
		result.redirect_to = path;
	}

	// nginx only applies its default proxy_redirect when the config has none of its own
	const customFiles = ["http_top", "http", "server_proxy"].map((file) => readFile(`${CUSTOM_DIR}/${file}.conf`));
	result.default_redirect = ![location.advanced_config, server_config, ...customFiles].some((config) =>
		hasDirective(config, "proxy_redirect"),
	);
	result.default_ssl_name = !hasDirective(location.advanced_config, "proxy_ssl_name");

	return result;
};
