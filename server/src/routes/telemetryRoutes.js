const express = require("express");

const {
  ingestTelemetry,
  getTelemetryHistory,
  getLatestTelemetry,
} = require("../controllers/telemetryController");
const {
  ingestTelemetryBatch,
} = require("../controllers/batchTelemetryController");

const router = express.Router();
const parseBinaryBatch = express.raw({
  type: "application/octet-stream",
  limit: "1mb",
});

router.post("/", (req, res, next) => {
  if (!req.is("application/octet-stream")) {
    return next("route");
  }

  return parseBinaryBatch(req, res, next);
}, ingestTelemetryBatch);
router.post("/", ingestTelemetry);
router.get("/", getTelemetryHistory);
router.get("/latest/:node_id", getLatestTelemetry);

module.exports = router;
