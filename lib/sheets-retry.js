const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_DELAY_MS = 8000;
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EAI_AGAIN'
]);

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function getErrorStatus(error) {
  return Number(
    error?.response?.status
    ?? error?.response?.data?.error?.code
    ?? error?.status
    ?? error?.code
  );
}

function getErrorReasons(error) {
  const details = error?.response?.data?.error?.errors;
  return Array.isArray(details)
    ? details.map((detail) => String(detail?.reason || ''))
    : [];
}

function isSheetsQuotaError(error) {
  const status = getErrorStatus(error);
  const message = [
    error?.message,
    error?.response?.data?.error?.message,
    ...getErrorReasons(error)
  ].filter(Boolean).join(' ');

  return status === 429
    || status === 8
    || /RESOURCE_EXHAUSTED|rateLimitExceeded|userRateLimitExceeded|quota metric|read requests per minute|too many requests/i.test(message);
}

function isTransientSheetsReadError(error) {
  const status = getErrorStatus(error);
  const code = String(error?.code || error?.cause?.code || '').toUpperCase();

  return status === 408
    || status === 425
    || (status >= 500 && status < 600)
    || TRANSIENT_NETWORK_CODES.has(code);
}

function getRetryAfterMs(error) {
  const headers = error?.response?.headers;
  const rawValue = typeof headers?.get === 'function'
    ? headers.get('retry-after')
    : headers?.['retry-after'];

  if (rawValue == null || rawValue === '') {
    return null;
  }

  const seconds = Number(rawValue);

  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }

  const retryAt = Date.parse(rawValue);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : null;
}

function createQuotaError(cause) {
  const error = new Error('잠시 Google Sheets 요청이 많습니다. 잠시 후 다시 시도해 주세요.', { cause });
  error.status = 503;
  error.code = 'SHEETS_QUOTA_EXCEEDED';
  return error;
}

function invokeReadWithoutClientRetry(method, target, args) {
  const callArgs = [...args];

  if (typeof callArgs[1] === 'function') {
    callArgs.splice(1, 0, { retry: false });
  } else {
    callArgs[1] = { ...(callArgs[1] || {}), retry: false };
  }

  return method.apply(target, callArgs);
}

async function withSheetsReadRetry(operation, options = {}) {
  const maxRetries = Number.isInteger(options.maxRetries)
    ? Math.max(0, options.maxRetries)
    : DEFAULT_MAX_RETRIES;
  const maxDelayMs = Number.isFinite(options.maxDelayMs)
    ? Math.max(0, options.maxDelayMs)
    : DEFAULT_MAX_DELAY_MS;
  const wait = options.sleep || sleep;
  const random = options.random || Math.random;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const quotaError = isSheetsQuotaError(error);

      if (!quotaError && !isTransientSheetsReadError(error)) {
        throw error;
      }

      if (attempt >= maxRetries) {
        throw quotaError ? createQuotaError(error) : error;
      }

      const retryAfterMs = getRetryAfterMs(error);
      const backoffMs = (2 ** attempt) * 1000 + Math.floor(random() * 1000);
      await wait(Math.min(retryAfterMs ?? backoffMs, maxDelayMs));
    }
  }
}

function wrapSheetsReadRetries(client, options = {}) {
  if (!client?.spreadsheets) {
    return client;
  }

  const wrappedValueFunctions = new WeakMap();
  const wrappedSpreadsheetFunctions = new WeakMap();
  const spreadsheets = client.spreadsheets;
  const values = spreadsheets.values;
  // googleapis resources expose some non-configurable properties. Proxying the
  // resource itself would violate Proxy invariants when a wrapped value is
  // returned, so use an empty forwarding target instead.
  const valuesProxy = values && new Proxy({}, {
    get(_target, property) {
      const value = Reflect.get(values, property, values);

      if (typeof value !== 'function') {
        return value;
      }

      if (!['get', 'batchGet'].includes(String(property))) {
        return value.bind(values);
      }

      if (!wrappedValueFunctions.has(value)) {
        wrappedValueFunctions.set(value, (...args) => withSheetsReadRetry(
          () => invokeReadWithoutClientRetry(value, values, args),
          options
        ));
      }

      return wrappedValueFunctions.get(value);
    }
  });
  const spreadsheetsProxy = new Proxy({}, {
    get(_target, property) {
      if (property === 'values' && valuesProxy) {
        return valuesProxy;
      }

      const value = Reflect.get(spreadsheets, property, spreadsheets);

      if (typeof value !== 'function') {
        return value;
      }

      if (property !== 'get') {
        return value.bind(spreadsheets);
      }

      if (!wrappedSpreadsheetFunctions.has(value)) {
        wrappedSpreadsheetFunctions.set(value, (...args) => withSheetsReadRetry(
          () => invokeReadWithoutClientRetry(value, spreadsheets, args),
          options
        ));
      }

      return wrappedSpreadsheetFunctions.get(value);
    }
  });

  return new Proxy({}, {
    get(_target, property) {
      if (property === 'spreadsheets') {
        return spreadsheetsProxy;
      }

      const value = Reflect.get(client, property, client);
      return typeof value === 'function' ? value.bind(client) : value;
    }
  });
}

module.exports = {
  isSheetsQuotaError,
  isTransientSheetsReadError,
  withSheetsReadRetry,
  wrapSheetsReadRetries
};
