const express = require("express");

const {
  ingestTelemetry,
  getTelemetryHistory,
  getLatestTelemetry,
} = require("../controllers/telemetryController");

const router = express.Router();

const rawOctetStream = express.raw({
  type: "application/octet-stream",
  limit: "1mb",
});

router.post("/", rawOctetStream, ingestTelemetry);
router.get("/", getTelemetryHistory);
router.get("/latest/:node_id", getLatestTelemetry);

module.exports = router;
