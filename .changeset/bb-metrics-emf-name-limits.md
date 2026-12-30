---
'@aws-cdk-blocks/bb-metrics': minor
'aws-cdk-blocks': minor
---

`emit` and `emitBatch` now check metric names, dimension keys and dimension values against the Embedded Metric Format rules, so a metric that CloudWatch would not publish is caught instead of written. Previously it was written, and CloudWatch dropped the metric without an error.

- A metric name longer than 255 characters, made only of whitespace, or with characters outside printable ASCII throws `MetricsErrors.InvalidMetricName`. The limit was 1024.
- A dimension key longer than 250 characters, made only of whitespace, with characters outside printable ASCII, or starting with `:` throws `MetricsErrors.InvalidDimensions`. The limit was 1024.
- A dimension value made only of whitespace or with characters outside printable ASCII does not throw, because dimension values are usually runtime data: that data point is not written and a warning is logged, like a `NaN` value. The rest of an `emitBatch` call is still written. A `defaultDimensions` value comes from code or config, so a whitespace-only or non-ASCII one throws `MetricsErrors.InvalidDimensions` from the `Metrics` constructor instead.
- A namespace longer than 255 characters throws `MetricsErrors.InvalidNamespace`. The limit was 256.
