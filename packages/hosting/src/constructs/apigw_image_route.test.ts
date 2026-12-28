// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Next.js image endpoint behind the API Gateway doors. OpenNext lists it as
 * `/_next/image*`, which has no API Gateway path form, and its image function
 * reads only payload 2.0 events, which a REST API doesn't send.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { HostingConstruct, type HostingConstructProps } from './hosting_construct.js';

/** Reads the event as OpenNext's `aws-apigw-v2` converter does, and answers in its result shape. */
const IMAGE_HANDLER = `export const handler = async (event) => ({
  statusCode: 200,
  headers: { 'content-type': 'application/json' },
  cookies: [],
  body: JSON.stringify({
    method: event.requestContext.http.method,
    path: event.rawPath,
    query: [...new URLSearchParams(event.rawQueryString)],
    accept: event.headers.accept,
  }),
  isBase64Encoded: false,
});
`;

const DOORS = [
	{ frontDoor: { kind: 'apiGateway' }, domain: undefined },
	{
		frontDoor: { kind: 'apiGateway', api: 'rest' },
		domain: { domainName: 'app.example.com', hostedZoneId: 'Z1234567890ABC', hostedZone: 'example.com' },
	},
] as const satisfies readonly Partial<HostingConstructProps>[];
const [HTTP, REST] = DOORS;

/** Each route's path, with its serialized integration. */
const routesOf = (t: Template): Map<string, string> => {
	const integrations = t.findResources('AWS::ApiGatewayV2::Integration');
	const resources = t.findResources('AWS::ApiGateway::Resource');
	const restPath = (id: string | undefined): string =>
		id && resources[id]
			? `${restPath(resources[id].Properties.ParentId.Ref)}/${resources[id].Properties.PathPart}`
			: '';
	return new Map([
		...Object.values(t.findResources('AWS::ApiGatewayV2::Route')).map((r): [string, string] => [
			String(r.Properties.RouteKey).replace(/^ANY /, ''),
			JSON.stringify(integrations[r.Properties.Target['Fn::Join'][1][1].Ref].Properties),
		]),
		...Object.values(t.findResources('AWS::ApiGateway::Method', { Properties: { HttpMethod: 'ANY' } })).map(
			(m): [string, string] => [restPath(m.Properties.ResourceId.Ref), JSON.stringify(m.Properties.Integration)],
		),
	]);
};

describe('the Next.js image endpoint behind the API Gateway doors', () => {
	let tmp: string;
	let imageBundle: string;
	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apigw-image-'));
		imageBundle = path.join(tmp, 'image');
		for (const dir of ['static', 'server', 'image']) fs.mkdirSync(path.join(tmp, dir));
		fs.writeFileSync(path.join(tmp, 'static', 'index.html'), '<html></html>');
		fs.writeFileSync(path.join(tmp, 'server', 'index.mjs'), 'export const handler = async () => ({});');
		fs.writeFileSync(path.join(imageBundle, 'index.mjs'), IMAGE_HANDLER);
	});
	afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

	const synth = (
		door: (typeof DOORS)[number],
		extra: Partial<HostingConstructProps> = {},
		basePath?: string,
		baseURL?: string,
	) => {
		const stack = new Stack(new App(), 'S', { env: { account: '111111111111', region: 'us-west-2' } });
		new HostingConstruct(stack, 'Hosting', {
			manifest: {
				version: 1,
				buildId: 'img1',
				basePath,
				compute: {
					default: {
						type: 'handler',
						bundle: path.join(tmp, 'server'),
						handler: 'index.handler',
						placement: 'regional',
						streaming: false,
					},
				},
				imageOptimization: {
					bundle: imageBundle,
					handler: 'index.handler',
					formats: ['webp'],
					sizes: [640],
					baseURL,
				},
				staticAssets: { directory: path.join(tmp, 'static') },
				routes: [
					{ pattern: '/_next/image*', target: 'image-optimization' },
					{ pattern: '/_next/data/*', target: 'default' },
					{ pattern: '/_next/*', target: 's3' },
					{ pattern: '/*', target: 'default' },
				],
			},
			...door,
			...extra,
		});
		return { stack, t: Template.fromStack(stack) };
	};
	const imageFunction = (t: Template) => {
		const [found] = Object.entries(t.findResources('AWS::Lambda::Function')).filter(([id]) =>
			id.includes('ImageOptimization'),
		);
		assert.ok(found, 'an image function');
		return { id: found[0], handler: String(found[1].Properties.Handler) };
	};

	for (const door of DOORS) {
		for (const basePath of [undefined, '/app']) {
			it(`${JSON.stringify(door.frontDoor)}, basePath ${basePath}: routes the endpoint to the image function`, () => {
				const { stack, t } = synth(door, {}, basePath);
				const image = imageFunction(t);
				const routes = routesOf(t);
				const base = basePath ?? '';
				// With `trailingSlash: true`, Next.js requests `/_next/image/`: only the greedy route matches it on an HTTP API.
				for (const route of ['/_next/image', '/_next/image/{proxy+}']) {
					assert.ok(routes.get(`${base}${route}`)?.includes(`"${image.id}"`), [...routes.keys()].join(', '));
				}
				assert.match(routes.get(`${base}/_next/{proxy+}`) ?? '', /AssetProxy/);
				const permissions = Object.values(
					t.findResources('AWS::Lambda::Permission', {
						Properties: { Principal: 'apigateway.amazonaws.com' },
					}),
				).filter((p) => JSON.stringify(p.Properties.FunctionName).includes(`"${image.id}"`));
				assert.equal(permissions.length, 1);
				const warnings = Annotations.fromStack(stack).findWarning(
					'*',
					Match.stringLikeRegexp('RouteNotExpressible'),
				);
				assert.equal(warnings.length, 0);
			});
		}
	}

	it('REST with no image function: no image route, as before', () => {
		const { stack, t } = synth(REST, { skipImageOptimization: true });
		assert.ok(!routesOf(t).has('/_next/image'));
		const warnings = Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('RouteNotExpressible'));
		assert.equal(warnings.length, 1);
	});

	it('REST: the image function answers a payload 1.0 event', async () => {
		const { handler } = imageFunction(synth(REST).t);
		const [moduleBase, exportName] = handler.split('.');
		const mod = await import(pathToFileURL(path.join(imageBundle, `${moduleBase}.mjs`)).href);
		const response = await mod[exportName]({
			resource: '/_next/image',
			path: '/_next/image',
			httpMethod: 'GET',
			headers: { Host: 'app.example.com', Accept: 'image/webp' },
			multiValueHeaders: { Host: ['app.example.com'], Accept: ['image/avif', 'image/webp'] },
			queryStringParameters: { url: '/a b&c.png', w: '640', q: '75' },
			multiValueQueryStringParameters: { url: ['/a b&c.png'], w: ['640'], q: ['75'] },
			requestContext: { httpMethod: 'GET', path: '/_next/image', identity: { sourceIp: '192.0.2.1' } },
			body: null,
			isBase64Encoded: false,
		});
		assert.deepEqual(JSON.parse(response.body), {
			method: 'GET',
			path: '/_next/image',
			query: [
				['url', '/a b&c.png'],
				['w', '640'],
				['q', '75'],
			],
			accept: 'image/avif,image/webp',
		});
		// A REST API answers 502 for a response with a field payload 1.0 doesn't have.
		assert.ok(!('cookies' in response));
	});

	it('HTTP: the image function keeps its own handler', () => {
		assert.equal(imageFunction(synth(HTTP).t).handler, 'index.handler');
	});

	it('REST: the IPX image function keeps its own handler', () => {
		assert.equal(imageFunction(synth(REST, {}, undefined, '/_ipx').t).handler, 'index.handler');
	});
});
