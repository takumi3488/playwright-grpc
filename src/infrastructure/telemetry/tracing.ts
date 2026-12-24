import type { ServerInterceptor } from "@grpc/grpc-js";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import {
	defaultResource,
	detectResources,
	envDetector,
	resourceFromAttributes,
} from "@opentelemetry/resources";
import {
	BatchSpanProcessor,
	type SpanExporter,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { createServerSpanInterceptor } from "./serverSpanInterceptor";

const DEFAULT_SERVICE_NAME = "playwright-grpc";
const FLUSH_TIMEOUT_MS = 3000;

let provider: TracerProvider | null = null;

/**
 * Makes export failures visible. Only the first one is logged, without the error
 * message, which can contain addresses.
 */
function reportFailures(exporter: SpanExporter): SpanExporter {
	let reported = false;
	return {
		export(spans, resultCallback) {
			exporter.export(spans, (result) => {
				if (result.error && !reported) {
					reported = true;
					const { name, code } = result.error as Error & { code?: unknown };
					console.warn(
						`OpenTelemetry span export failed (${name}, code ${code ?? "unknown"}). Later failures are not logged.`,
					);
				}
				resultCallback(result);
			});
		},
		shutdown: () => exporter.shutdown(),
		forceFlush: async () => exporter.forceFlush?.(),
	};
}

/**
 * Initializes tracing and returns the interceptors to install on the gRPC server.
 * Does nothing when OTEL_EXPORTER_OTLP_ENDPOINT is not set.
 *
 * The exporter reads the OTEL_EXPORTER_OTLP_* variables (endpoint, headers) itself.
 */
export function initTracing(): ServerInterceptor[] {
	const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
	if (!endpoint || process.env.OTEL_SDK_DISABLED === "true") {
		return [];
	}

	try {
		const logLevel = process.env.OTEL_LOG_LEVEL?.toUpperCase();
		if (logLevel && logLevel in DiagLogLevel) {
			diag.setLogger(
				new DiagConsoleLogger(),
				DiagLogLevel[logLevel as keyof typeof DiagLogLevel],
			);
		}

		if (!endpoint.includes("://")) {
			console.warn(
				"OTEL_EXPORTER_OTLP_ENDPOINT has no scheme, so TLS is used. Use http://host:port for a plaintext collector.",
			);
		}

		provider = new TracerProvider({
			// Later merges win: OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES override the defaults
			resource: defaultResource()
				.merge(resourceFromAttributes({ "service.name": DEFAULT_SERVICE_NAME }))
				.merge(detectResources({ detectors: [envDetector] })),
			spanProcessors: [
				new BatchSpanProcessor({
					exporter: reportFailures(new OTLPTraceExporter()),
				}),
			],
		});

		console.log("OpenTelemetry tracing enabled");
		return [createServerSpanInterceptor(provider.getTracer("grpc-server"))];
	} catch (error) {
		// Telemetry must never prevent the server from starting
		console.warn(
			`OpenTelemetry tracing disabled: ${error instanceof Error ? error.name : "unknown error"}`,
		);
		return [];
	}
}

/**
 * Sends the remaining spans, waiting at most `timeoutMs`
 */
export async function shutdownTracing(
	timeoutMs = FLUSH_TIMEOUT_MS,
): Promise<void> {
	const current = provider;
	if (!current) {
		return;
	}
	provider = null;

	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		// Export failures are already reported by the exporter wrapper
		current.shutdown().catch(() => {}),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeoutMs);
		}),
	]);
	clearTimeout(timer);
}
