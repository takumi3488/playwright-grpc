import { isIP } from "node:net";
import * as grpc from "@grpc/grpc-js";
import { SpanKind, SpanStatusCode, type Tracer } from "@opentelemetry/api";

/** Status codes that mean a server side failure (OpenTelemetry gRPC conventions) */
const SERVER_ERROR_CODES = new Set<grpc.status>([
	grpc.status.UNKNOWN,
	grpc.status.DEADLINE_EXCEEDED,
	grpc.status.UNIMPLEMENTED,
	grpc.status.INTERNAL,
	grpc.status.UNAVAILABLE,
	grpc.status.DATA_LOSS,
]);

/**
 * Returns the host name of the URL a request opens. IP addresses are not returned.
 */
function urlHostName(request: unknown): string | undefined {
	const url = (request as { url?: unknown } | null)?.url;
	if (typeof url !== "string" || !URL.canParse(url)) {
		return undefined;
	}

	const { protocol, hostname } = new URL(url);
	if (protocol !== "http:" && protocol !== "https:") {
		return undefined;
	}
	// IPv6 addresses are bracketed
	return hostname.startsWith("[") || isIP(hostname) ? undefined : hostname;
}

/**
 * Creates one server span per gRPC call.
 *
 * Only the RPC name, the status code, the duration and the host name of the URL
 * are recorded. Never add messages, metadata, error details or other request fields.
 */
export function createServerSpanInterceptor(
	tracer: Tracer,
): grpc.ServerInterceptor {
	return (methodDescriptor, call) => {
		const [, service = "", method = ""] = methodDescriptor.path.split("/");
		const span = tracer.startSpan(`${service}/${method}`, {
			kind: SpanKind.SERVER,
			attributes: {
				"rpc.system": "grpc",
				"rpc.service": service,
				"rpc.method": method,
			},
		});

		let ended = false;
		const end = (code: grpc.status) => {
			if (ended) {
				return;
			}
			ended = true;
			span.setAttribute("rpc.grpc.status_code", code);
			if (SERVER_ERROR_CODES.has(code)) {
				span.setAttribute("error.type", grpc.status[code]);
				span.setStatus({ code: SpanStatusCode.ERROR });
			}
			span.end();
		};

		const responder = new grpc.ResponderBuilder()
			.withStart((next) => {
				next(
					new grpc.ServerListenerBuilder()
						.withOnReceiveMessage((message, nextMessage) => {
							const host = urlHostName(message);
							if (host) {
								span.setAttribute("url.domain", host);
							}
							nextMessage(message);
						})
						// Also runs after a status was sent. It ends the span only when none
						// went through sendStatus: client cancellation or deadline.
						.withOnCancel(() => {
							end(
								Date.now() >= Number(call.getDeadline())
									? grpc.status.DEADLINE_EXCEEDED
									: grpc.status.CANCELLED,
							);
						})
						.build(),
				);
			})
			.withSendStatus((status, next) => {
				end(status.code ?? grpc.status.UNKNOWN);
				next(status);
			})
			.build();

		return new grpc.ServerInterceptingCall(call, responder);
	};
}
