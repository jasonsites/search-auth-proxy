# Glossary

**Search authentication proxy** — An intermediary that authenticates HTTP
requests to an OpenSearch or Elasticsearch endpoint on a client's behalf.

**Authentication adapter** — The part of the **search authentication proxy**
responsible for a particular authentication mechanism, such as AWS Signature
Version 4 (SigV4). The endpoint's requirements determine the mechanism, not
the cloud where the endpoint runs.

**Managed domain** — An Amazon OpenSearch Service cluster running OpenSearch
or a supported legacy Elasticsearch version. Its SigV4 service name is `es`
for either engine.

**Serverless collection** — A group of indexes in Amazon OpenSearch Serverless.
Its SigV4 service name is `aoss`. Serverless is a deployment model, not a
different name for Elasticsearch.
