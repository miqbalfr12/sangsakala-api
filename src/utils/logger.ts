import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import path from "path";

const logDir = path.join(process.cwd(), "logs");

const customFormat = winston.format.combine(
  winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
  winston.format.printf((info) => {
    return `[${info.timestamp}] [${info.level.toUpperCase()}] ${info.message}`;
  })
);

export const logger = winston.createLogger({
  level: "info",
  format: customFormat,
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(winston.format.colorize(), customFormat),
    }),
    new DailyRotateFile({
      filename: path.join(logDir, "api-access-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      zippedArchive: true,
      maxSize: "20m",
      // maxFiles parameter is intentionally omitted so files are NEVER auto-deleted
      level: "info",
    }),
    new DailyRotateFile({
      filename: path.join(logDir, "api-error-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      zippedArchive: true,
      maxSize: "20m",
      level: "error",
    }),
  ],
});

export const paymentLogger = winston.createLogger({
  level: "info",
  format: customFormat,
  transports: [
    new DailyRotateFile({
      filename: path.join(logDir, "api-payment-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      zippedArchive: true,
      maxSize: "20m",
    }),
  ],
});
