const serverless = require("serverless-http");
const app = require("../../server");

const handler = serverless(app);

exports.handler = async (event, context) => {
  const nextEvent = { ...event };
  if (typeof nextEvent.path === "string" && nextEvent.path.startsWith("/.netlify/functions/api")) {
    const tail = nextEvent.path.slice("/.netlify/functions/api".length) || "/";
    nextEvent.path = `/api${tail === "/" ? "" : tail}`;
  }
  return handler(nextEvent, context);
};
