import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { resolve } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { SpanStatusCode } from "@opentelemetry/api";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { createServerSpanInterceptor } from "./serverSpanInterceptor";

const definition = grpc.loadPackageDefinition(
	protoLoader.loadSync(
		resolve(
			import.meta.dir,
			"../../../proto/browser_proxy/v1/browser_proxy.proto",
		),
		{ defaults: true, oneofs: true },
	),
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- accessing nested proto package
) as any;
const Service = definition.browser_proxy.v1.BrowserProxyService;

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({
	spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
const server = new grpc.Server({
	interceptors: [createServerSpanInterceptor(provider.getTracer("test"))],
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamically loaded client
let client: any;

beforeAll(async () => {
	server.addService(Service.service, {
		NavigatePage: (
			call: grpc.ServerUnaryCall<{ url: string }, unknown>,
			callback: grpc.sendUnaryData<unknown>,
		) => {
			if (call.request.url.endsWith("/hang")) {
				return;
			}
			if (call.request.url.endsWith("/fail")) {
				callback({ code: grpc.status.INTERNAL, details: "secret detail" });
				return;
			}
			callback(null, { pageId: "page", statusCode: 200 });
		},
		DownloadFile: (call: grpc.ServerWritableStream<unknown, unknown>) => {
			call.write({ data: Buffer.from("secret data") });
			call.end();
		},
	});
	const port = await new Promise<number>((done, fail) => {
		server.bindAsync(
			"127.0.0.1:0",
			grpc.ServerCredentials.createInsecure(),
			(error, bound) => (error ? fail(error) : done(bound)),
		);
	});
	client = new Service(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
});

afterAll(() => {
	client.close();
	server.forceShutdown();
});

beforeEach(() => exporter.reset());

function navigate(url: string, options: grpc.CallOptions = {}) {
	return new Promise<grpc.ServiceError | null>((done) => {
		client.NavigatePage(
			{ sessionId: "secret-session", url },
			options,
			(error: grpc.ServiceError | null) => done(error),
		);
	});
}

async function finishedSpan() {
	for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) {
		await Bun.sleep(10);
	}
	const spans = exporter.getFinishedSpans();
	expect(spans).toHaveLength(1);
	return spans[0]!;
}

describe("createServerSpanInterceptor", () => {
	it("records only the RPC, the status and the URL host name", async () => {
		await navigate("https://user:pass@example.com:8443/secret/path?token=x#y");

		const span = await finishedSpan();
		expect(span.name).toBe("browser_proxy.v1.BrowserProxyService/NavigatePage");
		expect(span.attributes).toEqual({
			"rpc.system": "grpc",
			"rpc.service": "browser_proxy.v1.BrowserProxyService",
			"rpc.method": "NavigatePage",
			"rpc.grpc.status_code": grpc.status.OK,
			"url.domain": "example.com",
		});
		expect(span.events).toEqual([]);
	});

	it.each(["http://192.0.2.1/", "http://[2001:db8::1]/", "not a url"])(
		"does not record a host for %s",
		async (url) => {
			await navigate(url);

			expect((await finishedSpan()).attributes["url.domain"]).toBeUndefined();
		},
	);

	it("marks server errors without the message", async () => {
		await navigate("https://example.com/fail");

		const span = await finishedSpan();
		expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
		expect(span.attributes["error.type"]).toBe("INTERNAL");
		expect(span.events).toEqual([]);
	});

	it("records the status of a server stream", async () => {
		await new Promise<void>((done) => {
			const stream = client.DownloadFile({
				sessionId: "s",
				url: "https://files.example.com/secret",
			});
			stream.on("end", () => done());
			stream.on("data", () => {});
		});

		const span = await finishedSpan();
		expect(span.attributes["rpc.grpc.status_code"]).toBe(grpc.status.OK);
		expect(span.attributes["url.domain"]).toBe("files.example.com");
	});

	it("ends the span when the deadline is exceeded", async () => {
		await navigate("https://example.com/hang", { deadline: Date.now() + 200 });

		const span = await finishedSpan();
		expect(span.attributes["rpc.grpc.status_code"]).toBe(
			grpc.status.DEADLINE_EXCEEDED,
		);
	});

	it("ends the span when the client cancels", async () => {
		const call = client.NavigatePage(
			{ sessionId: "s", url: "https://example.com/hang" },
			() => {},
		);
		await Bun.sleep(100);
		call.cancel();

		const span = await finishedSpan();
		expect(span.attributes["rpc.grpc.status_code"]).toBe(grpc.status.CANCELLED);
	});
});
