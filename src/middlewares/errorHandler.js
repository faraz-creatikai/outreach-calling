export const errorHandler = (err, _req, res, _next) => {
  console.error(err.stack);

  const statusCode = err.statusCode || 500;
  const message =
    statusCode === 500 && !err.isOperational
      ? 'Internal Server Error'
      : err.message || 'Internal Server Error';

  res.status(statusCode).json({
    success: false,
    statusCode,
    message,
  });
};3