import { afterEach, describe, expect, it } from "bun:test";
import { initTracing, shutdownTracing } from "./tracing";

const original = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

afterEach(async () => {
	await shutdownTracing(100);
	if (original === undefined) {
		delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	} else {
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = original;
	}
});

describe("initTracing", () => {
	it("does nothing without an endpoint", () => {
		delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

		expect(initTracing()).toEqual([]);
	});

	it("installs the interceptor when an endpoint is set", () => {
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:1";

		expect(initTracing()).toHaveLength(1);
	});
});
