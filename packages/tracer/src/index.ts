import { context, type Tracer as OtTracer, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, WebTracerProvider } from "@opentelemetry/sdk-trace-web";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { type IMetrics } from "@ts-drp/types";
import { isAsyncGenerator, isGenerator, isPromise } from "@ts-drp/utils";

import { initContextManager } from "./context-manager.js";

let enabled = false;
let provider: WebTracerProvider | undefined;
let exporter: OTLPTraceExporter | undefined;

let tracingGeneration = 0;
let initializing: Readonly<{ generation: number; task: Promise<void> }> | undefined;

const DEFAULT_EXPORTER_URL = "http://127.0.0.1:4318/v1/traces";
const DEFAULT_EXPORTER_HEADERS = {
	"Content-Type": "application/json",
	"Access-Control-Allow-Headers": "*",
	"Access-Control-Allow-Origin": "*",
};

export type EnableTracingOptions = {
	provider?: {
		serviceName?: string;
		exporterUrl?: string;
		exporterHeaders?: Record<string, string>;
	};
};

/**
 * Enables tracing with the given options. Await before starting traced work;
 * disabled imports never install a browser context manager or patch callbacks.
 * @param opts - The options for enabling tracing.
 */
export const enableTracing = (opts: EnableTracingOptions = {}): Promise<void> => {
	if (isTracingEnabled()) return Promise.resolve();
	if (initializing?.generation === tracingGeneration) return initializing.task;
	const generation = tracingGeneration;
	const options =
		opts.provider === undefined
			? undefined
			: {
					...opts.provider,
					...(opts.provider.exporterHeaders === undefined
						? {}
						: { exporterHeaders: { ...opts.provider.exporterHeaders } }),
				};
	const task = Promise.resolve().then(async () => {
		// The browser implementation loads its context manager asynchronously.
		await Promise.resolve(initContextManager());
		if (generation !== tracingGeneration) return;
		initProvider(options);
		if (generation === tracingGeneration) enabled = true;
	});
	initializing = Object.freeze({ generation, task });
	void task.then(
		() => {
			if (initializing?.task === task) initializing = undefined;
		},
		() => {
			if (initializing?.task === task) initializing = undefined;
			if (generation === tracingGeneration) {
				enabled = false;
				provider = undefined;
				exporter = undefined;
			}
		}
	);
	return task;
};

/**
 * Disables tracing by resetting the tracer, provider, and exporter.
 */
export const disableTracing = (): void => {
	tracingGeneration++;
	initializing = undefined;
	enabled = false;
	provider = undefined;
	exporter = undefined;
};

/**
 * Reports whether tracing is currently active.
 * Hot-path callers can use this to avoid wrapper allocation when disabled.
 * @returns True when a tracer provider is enabled.
 */
export const isTracingEnabled = (): boolean => enabled && provider !== undefined;

async function wrapPromise<T>(
	promise: Promise<T>,
	span: Span,
	setResultAttributes?: (span: Span, result: T) => void
): Promise<T> {
	return promise
		.then((res) => {
			setResultAttributes?.(span, res);
			span.setStatus({ code: SpanStatusCode.OK });
			return res;
		})
		.catch((err: Error) => {
			span.recordException(err);
			span.setStatus({ code: SpanStatusCode.ERROR, message: err.toString() });
			throw err;
		})
		.finally(() => {
			span.end();
		});
}

function wrapGenerator<T>(gen: Generator<T>, span: Span): Generator<T> {
	const iter = gen[Symbol.iterator]();

	const wrapped: Generator<T> = {
		next: () => {
			try {
				const res = iter.next();

				if (res.done === true) {
					span.setStatus({ code: SpanStatusCode.OK });
					span.end();
				}
				return res;
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				span.recordException(error);
				span.setStatus({
					code: SpanStatusCode.ERROR,
					message: error.toString(),
				});
				span.end();

				throw error;
			}
		},
		return: (value) => {
			return iter.return(value);
		},
		throw: (err) => {
			return iter.throw(err);
		},
		[Symbol.iterator]: () => {
			return wrapped;
		},
	};

	return wrapped;
}

function wrapAsyncGenerator<T>(gen: AsyncGenerator<T>, span: Span): AsyncGenerator<T> {
	const iter = gen[Symbol.asyncIterator]();

	const wrapped: AsyncGenerator<T> = {
		next: async () => {
			try {
				const res = await iter.next();

				if (res.done === true) {
					span.setStatus({ code: SpanStatusCode.OK });
					span.end();
				}
				return res;
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				span.recordException(error);
				span.setStatus({
					code: SpanStatusCode.ERROR,
					message: error.toString(),
				});
				span.end();

				throw error;
			}
		},
		return: async (value) => {
			return iter.return(value);
		},
		throw: async (err) => {
			return iter.throw(err);
		},
		[Symbol.asyncIterator]: () => {
			return wrapped;
		},
	};

	return wrapped;
}

/**
 * A class that implements the IMetrics interface using OpenTelemetry.
 */
export class OpentelemetryMetrics implements IMetrics {
	private tracer: OtTracer | undefined;
	private tracerProvider: WebTracerProvider | undefined;
	private readonly tracerName: string;

	/**
	 * Creates a new OpentelemetryMetrics instance.
	 * @param tracerName - The name of the tracer.
	 */
	constructor(tracerName: string) {
		this.tracerName = tracerName;
	}

	/**
	 * Traces a function.
	 * @param name - The name of the function.
	 * @param fn - The function to trace.
	 * @param setAttributes - The attributes to set on the span.
	 * @param setResultAttributes
	 * @returns - The traced function.
	 */
	public traceFunc<Args extends unknown[], Return>(
		name: string,
		fn: (...args: Args) => Return,
		setAttributes?: (span: Span, ...args: Args) => void,
		setResultAttributes?: (span: Span, result: Awaited<Return>) => void
	): (...args: Args) => Return {
		return (...args: Args): Return => {
			if (!enabled || !provider) {
				return fn(...args);
			}
			if (!this.tracer || this.tracerProvider !== provider) {
				this.tracer = provider.getTracer(this.tracerName);
				this.tracerProvider = provider;
			}
			const parentContext = context.active();
			const span = this.tracer.startSpan(name, {}, parentContext);

			if (setAttributes) {
				setAttributes(span, ...args);
			}

			let result: Return;
			const childContext = trace.setSpan(parentContext, span);
			try {
				result = context.with(childContext, fn, undefined, ...args);
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				span.recordException(error);
				span.setStatus({
					code: SpanStatusCode.ERROR,
					message: error.toString(),
				});
				span.end();
				throw error;
			}

			if (isPromise<unknown>(result)) {
				return wrapPromise(
					result,
					span,
					setResultAttributes as ((span: Span, result: unknown) => void) | undefined
				) as Return;
			}
			if (isGenerator(result)) {
				return wrapGenerator(result, span) as Return;
			}
			if (isAsyncGenerator(result)) {
				return wrapAsyncGenerator(result, span) as Return;
			}

			setResultAttributes?.(span, result as Awaited<Return>);
			span.setStatus({ code: SpanStatusCode.OK });
			span.end();
			return result;
		};
	}
}

const initExporter = (opts: EnableTracingOptions["provider"]): OTLPTraceExporter => {
	if (exporter) return exporter;

	exporter = new OTLPTraceExporter({
		url: opts?.exporterUrl ?? DEFAULT_EXPORTER_URL,
		headers: opts?.exporterHeaders ? opts.exporterHeaders : DEFAULT_EXPORTER_HEADERS,
	});

	return exporter;
};

const initProvider = (opts: EnableTracingOptions["provider"]): void => {
	if (provider) return;

	const resource = resourceFromAttributes({
		[ATTR_SERVICE_NAME]: opts?.serviceName ?? "unknown_service",
	});
	const exporter = initExporter(opts);
	const spanProcessor = new BatchSpanProcessor(exporter, {
		// Configuration options for batching
		maxQueueSize: 2048, // Maximum number of spans kept in the queue before dropping
		scheduledDelayMillis: 5000, // Interval for sending queued spans in milliseconds
		exportTimeoutMillis: 30000, // Timeout for exporting a batch
		maxExportBatchSize: 512, // Maximum number of spans per batch
	});

	provider = new WebTracerProvider({
		resource,
		spanProcessors: [spanProcessor],
	});

	provider.register();
};

/**
 * Flushes the provider.
 */
export const flush = async (): Promise<void> => {
	await provider?.forceFlush();
};
