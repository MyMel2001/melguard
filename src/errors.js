'use strict';

class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', code = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

function toOpenAIError(err) {
  return {
    error: {
      message: err.message,
      type: err.type ?? 'server_error',
      param: null,
      code: err.code ?? null,
    },
  };
}

module.exports = { HttpError, toOpenAIError };
