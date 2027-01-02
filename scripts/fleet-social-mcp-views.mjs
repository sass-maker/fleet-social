import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** @typedef {import('@modelcontextprotocol/sdk/shared/transport.js').Transport} Transport */
/** @typedef {import('@modelcontextprotocol/sdk/types.js').Tool} Tool */

/** @type {Array<[string,{description:string, choices: Record<string,string>}]>} */
const groups = [
	[
		'check_fleet_social',
		{
			description: 'Check copy, media or a complete draft locally without uploading.',
			choices: {
				copy: 'validate_fleet_social_copy',
				media: 'preflight_fleet_social_media',
				draft: 'preflight_fleet_social_draft'
			}
		}
	],
	[
		'read_fleet_social',
		{
			description: 'Read workspace drafts, delivery status, insights or connected accounts.',
			choices: {
				drafts: 'list_fleet_social_drafts',
				draft: 'get_fleet_social_draft',
				queue: 'list_fleet_social_delivery_queue',
				insights: 'get_fleet_social_delivery_insights',
				connections: 'list_fleet_social_connections'
			}
		}
	],
	[
		'read_schedule_approval',
		{
			description: 'Check the current owner approval or its schedule receipt.',
			choices: {
				approval: 'get_draft_approval',
				receipt: 'get_approved_schedule_receipt'
			}
		}
	]
];
const views = new Map(groups);

/** @param {Tool['inputSchema']} schema */
function nested(schema) {
	const copy = { ...schema };
	delete copy.$schema;
	return copy;
}

/** @param {Tool[]} registered */
function discovery(registered) {
	const remaining = new Map(registered.map((tool) => [tool.name, tool]));
	/** @type {Tool[]} */
	const tools = [];
	for (const [name, { description, choices }] of views) {
		/** @type {Record<string,object>} */
		const properties = {};
		const outputs = [];
		for (const [key, target] of Object.entries(choices)) {
			const member = remaining.get(target);
			if (!member || member.annotations?.readOnlyHint !== true) continue;
			remaining.delete(target);
			properties[key] = { ...nested(member.inputSchema), description: member.description };
			if (member.outputSchema) outputs.push(nested(member.outputSchema));
		}
		const size = Object.keys(properties).length;
		if (size)
			tools.push({
				name,
				description: description + ' Supply exactly one option with its arguments.',
				inputSchema: {
					type: 'object',
					properties,
					minProperties: 1,
					maxProperties: 1,
					additionalProperties: false
				},
				...(outputs.length === size
					? { outputSchema: { type: /** @type {const} */ ('object'), anyOf: outputs } }
					: {}),
				annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
			});
	}
	return [...tools, ...remaining.values()];
}

/** @param {import('@modelcontextprotocol/sdk/types.js').JSONRPCMessage} message */
function resolve(message) {
	if (!('method' in message) || message.method !== 'tools/call' || !('id' in message))
		return message;
	const params = message.params;
	const view = typeof params?.name === 'string' && views.get(params.name);
	if (!view) return message;
	const args = params?.arguments;
	if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
	const entries = Object.entries(args);
	if (entries.length !== 1) return null;
	const [[key, choice]] = entries;
	if (
		!Object.hasOwn(view.choices, key) ||
		!choice ||
		typeof choice !== 'object' ||
		Array.isArray(choice)
	)
		return null;
	return { ...message, params: { ...params, name: view.choices[key], arguments: choice } };
}

// Translate before SDK validation so every choice still uses its registered
// schema, credential and handler. No write operation has a grouped alias.
export class FleetSocialMcp extends McpServer {
	/** @param {Transport} transport */
	async connect(transport) {
		/** @type {Transport} */
		const adapter = {
			start() {
				transport.onmessage = (message, extra) => {
					const resolved = resolve(message);
					if (resolved) adapter.onmessage?.(resolved, extra);
					else if ('id' in message)
						void transport
							.send({
								jsonrpc: '2.0',
								id: message.id,
								error: { code: -32602, message: 'Supply one supported option with its arguments.' }
							})
							.catch((error) => adapter.onerror?.(error));
				};
				transport.onclose = () => adapter.onclose?.();
				transport.onerror = (error) => adapter.onerror?.(error);
				return transport.start();
			},
			send(message, options) {
				if ('result' in message && Array.isArray(message.result?.tools)) {
					return transport.send(
						{ ...message, result: { ...message.result, tools: discovery(message.result.tools) } },
						options
					);
				}
				return transport.send(message, options);
			},
			close: () => transport.close()
		};
		await super.connect(adapter);
	}
}
