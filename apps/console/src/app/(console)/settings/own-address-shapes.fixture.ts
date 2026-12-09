// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// "Your own address" as the host answered DataConnect 0.7.63 (gozar own-address adapter) on
// 2026-12-08, after the owner gave the address and approved its setup step: the draft
// (GET /drafts/:id) and the service's setup (GET /setup-operations/:id). Only the address
// is replaced. The setup is complete, yet the draft still lists the setup step, because the
// library declares its configuration actions statically.
export const ownAddressDraft = {
  "baseRevision": "e5de7123-0d50-4735-b3dd-69dfa114ec36",
  "configuration": {
    "actions": [
      {
        "consent": {
          "consentFactsDigest": "consent-v1:e998f93038666b81af08221a90ec1f609882aa7f365751ecac2313210b480535",
          "disclosures": {
            "action": {
              "digest": "13368b60f45059e822019992c14ee253d3f6b54d022a2a0d5ca3c730acb6d529",
              "disclosure": {
                "links": [],
                "revision": "disc-6046ee9650c1",
                "text": "Validate an existing owner-managed HTTPS origin against this instance. The address, route and certificate stay under the owner’s control; Gozar creates and deletes nothing."
              },
              "id": "origin",
              "kind": "provide-value",
              "label": "Provide the HTTPS address you run",
              "required": true,
              "valueFormat": "https-origin",
              "valueLabel": "HTTPS address",
              "valuePlaceholder": "https://app.example.com"
            }
          },
          "facts": [
            {
              "affectsConsent": true,
              "asOf": null,
              "group": "privacy",
              "id": "payload-readers",
              "known": true,
              "label": "Payload readers",
              "reason": null,
              "source": "adapter architecture: adapters/providers/own-address/definition.json#adapter.capabilities.traffic",
              "value": "Architecture classification: the owner-managed proxy may read payloads; its actual TLS termination and reader access have not been observed. Selecting this address does not grant Gozar authority over the proxy or its owner. This is not a live deployment observation."
            },
            {
              "affectsConsent": true,
              "asOf": null,
              "group": "privacy",
              "id": "payload-readers-deployment",
              "known": false,
              "label": "Actual deployment payload readers",
              "reason": "not-observed",
              "source": "gozar:catalog:no-deployment-observation",
              "value": null
            }
          ],
          "scope": {
            "actionDigest": "13368b60f45059e822019992c14ee253d3f6b54d022a2a0d5ca3c730acb6d529",
            "actionId": "origin",
            "configurationRevision": "3e7dea07-e88f-4dc0-b20a-f088e7d6b333",
            "disclosureRevision": "disc-6046ee9650c1",
            "draftId": "381988a7-599a-4bfa-bf7f-8fee57e6c445",
            "kind": "setup",
            "providerId": "own-address",
            "registryId": "registry-v1:49453e73de235fcb74699515d7c9ec4de9d72aa1a48cb419117227a0c3ee76ef",
            "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189"
          }
        },
        "digest": "13368b60f45059e822019992c14ee253d3f6b54d022a2a0d5ca3c730acb6d529",
        "disclosure": {
          "links": [],
          "revision": "disc-6046ee9650c1",
          "text": "Validate an existing owner-managed HTTPS origin against this instance. The address, route and certificate stay under the owner’s control; Gozar creates and deletes nothing."
        },
        "id": "origin",
        "kind": "provide-value",
        "label": "Provide the HTTPS address you run",
        "required": true,
        "valueFormat": "https-origin",
        "valueLabel": "HTTPS address",
        "valuePlaceholder": "https://app.example.com"
      },
      {
        "consent": {
          "consentFactsDigest": "consent-v1:0ad6d94bc5f514a59807fa470242352c82513af50004070c28038ebbbe0a0410",
          "disclosures": {
            "action": {
              "digest": "53858311a771e847196ab1c7c410427ee32f03dc1f14bd9f37d226e9a3c72672",
              "disclosure": {
                "links": [],
                "revision": "disc-6046ee9650c1",
                "text": "Validate an existing owner-managed HTTPS origin against this instance. The address, route and certificate stay under the owner’s control; Gozar creates and deletes nothing."
              },
              "id": "own-address-setup",
              "kind": "gozar-runs",
              "label": "Set up an existing HTTPS address",
              "step": {
                "actor": "machine",
                "permission": {
                  "id": "own-address-setup",
                  "label": "Set up an existing HTTPS address"
                },
                "verification": "host",
                "purpose": "configure"
              }
            }
          },
          "facts": [
            {
              "affectsConsent": true,
              "asOf": null,
              "group": "privacy",
              "id": "payload-readers",
              "known": true,
              "label": "Payload readers",
              "reason": null,
              "source": "adapter architecture: adapters/providers/own-address/definition.json#adapter.capabilities.traffic",
              "value": "Architecture classification: the owner-managed proxy may read payloads; its actual TLS termination and reader access have not been observed. Selecting this address does not grant Gozar authority over the proxy or its owner. This is not a live deployment observation."
            },
            {
              "affectsConsent": true,
              "asOf": null,
              "group": "privacy",
              "id": "payload-readers-deployment",
              "known": false,
              "label": "Actual deployment payload readers",
              "reason": "not-observed",
              "source": "gozar:catalog:no-deployment-observation",
              "value": null
            }
          ],
          "scope": {
            "actionDigest": "53858311a771e847196ab1c7c410427ee32f03dc1f14bd9f37d226e9a3c72672",
            "actionId": "own-address-setup",
            "configurationRevision": "3e7dea07-e88f-4dc0-b20a-f088e7d6b333",
            "disclosureRevision": "disc-6046ee9650c1",
            "draftId": "381988a7-599a-4bfa-bf7f-8fee57e6c445",
            "kind": "setup",
            "providerId": "own-address",
            "registryId": "registry-v1:49453e73de235fcb74699515d7c9ec4de9d72aa1a48cb419117227a0c3ee76ef",
            "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189"
          }
        },
        "digest": "53858311a771e847196ab1c7c410427ee32f03dc1f14bd9f37d226e9a3c72672",
        "disclosure": {
          "links": [],
          "revision": "disc-6046ee9650c1",
          "text": "Validate an existing owner-managed HTTPS origin against this instance. The address, route and certificate stay under the owner’s control; Gozar creates and deletes nothing."
        },
        "id": "own-address-setup",
        "kind": "gozar-runs",
        "label": "Set up an existing HTTPS address",
        "step": {
          "actor": "machine",
          "permission": {
            "id": "own-address-setup",
            "label": "Set up an existing HTTPS address"
          },
          "verification": "host",
          "purpose": "configure"
        }
      },
      {
        "consent": {
          "consentFactsDigest": "consent-v1:4b0eeb0554ce9eac2d7e1d16f872d82ea1f8a06af508bde79ce772e55c27a4b8",
          "disclosures": {
            "action": {
              "digest": "sha256:fca0887680dcc6d39aeb49edf17f880534283c3d23d64b4176697b834953b14d",
              "disclosure": {
                "links": [],
                "revision": "clear-input-v1",
                "text": "Remove this input reference from the draft. Commit after closing affected routes. Credential bytes and vendor accounts are unchanged."
              },
              "id": "clear-input-181fdd46fc4a7246b9f4f1eb",
              "inputId": "origin",
              "kind": "clear-input",
              "label": "Forget configured input"
            }
          },
          "facts": [
            {
              "affectsConsent": true,
              "asOf": null,
              "group": "privacy",
              "id": "payload-readers",
              "known": true,
              "label": "Payload readers",
              "reason": null,
              "source": "adapter architecture: adapters/providers/own-address/definition.json#adapter.capabilities.traffic",
              "value": "Architecture classification: the owner-managed proxy may read payloads; its actual TLS termination and reader access have not been observed. Selecting this address does not grant Gozar authority over the proxy or its owner. This is not a live deployment observation."
            },
            {
              "affectsConsent": true,
              "asOf": null,
              "group": "privacy",
              "id": "payload-readers-deployment",
              "known": false,
              "label": "Actual deployment payload readers",
              "reason": "not-observed",
              "source": "gozar:catalog:no-deployment-observation",
              "value": null
            }
          ],
          "scope": {
            "actionDigest": "sha256:fca0887680dcc6d39aeb49edf17f880534283c3d23d64b4176697b834953b14d",
            "actionId": "clear-input-181fdd46fc4a7246b9f4f1eb",
            "configurationRevision": "3e7dea07-e88f-4dc0-b20a-f088e7d6b333",
            "disclosureRevision": "clear-input-v1",
            "draftId": "381988a7-599a-4bfa-bf7f-8fee57e6c445",
            "kind": "setup",
            "providerId": "own-address",
            "registryId": "registry-v1:49453e73de235fcb74699515d7c9ec4de9d72aa1a48cb419117227a0c3ee76ef",
            "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189"
          }
        },
        "digest": "sha256:fca0887680dcc6d39aeb49edf17f880534283c3d23d64b4176697b834953b14d",
        "disclosure": {
          "links": [],
          "revision": "clear-input-v1",
          "text": "Remove this input reference from the draft. Commit after closing affected routes. Credential bytes and vendor accounts are unchanged."
        },
        "id": "clear-input-181fdd46fc4a7246b9f4f1eb",
        "inputId": "origin",
        "kind": "clear-input",
        "label": "Forget configured input"
      }
    ],
    "credentials": {},
    "inputRequirements": [
      {
        "actionId": "origin",
        "help": "Provide the HTTPS address you run",
        "id": "origin",
        "kind": "https-origin",
        "label": "HTTPS address",
        "obtainUrl": null,
        "required": true,
        "secret": false,
        "validation": "syntax-only"
      }
    ],
    "revision": "3e7dea07-e88f-4dc0-b20a-f088e7d6b333",
    "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189",
    "values": {
      "origin": "https://app.example.com"
    }
  },
  "draftId": "381988a7-599a-4bfa-bf7f-8fee57e6c445",
  "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189"
} as const

export const ownAddressCompleteSetup = {
  "operationId": "0311578d-c09e-47fc-8de7-94e3820964be",
  "revision": 3,
  "state": "complete",
  "scope": {
    "registryId": "registry-v1:49453e73de235fcb74699515d7c9ec4de9d72aa1a48cb419117227a0c3ee76ef",
    "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189",
    "providerId": "own-address",
    "configurationRevision": "3e7dea07-e88f-4dc0-b20a-f088e7d6b333",
    "draftId": "381988a7-599a-4bfa-bf7f-8fee57e6c445"
  },
  "evidence": {
    "known": true,
    "value": {
      "stepId": "origin",
      "source": "host",
      "observedAt": "2026-12-08T23:24:39.587Z",
      "summary": "The HTTPS address is configured. The route still needs its own approval, mapping and client proof."
    }
  },
  "nextAction": {
    "consent": {
      "consentFactsDigest": "consent-v1:8fc1da65f644e320f3ab1f19ad573e61423f1a7ad10bc1e97b7c3661651272a3",
      "disclosures": {
        "action": {
          "digest": "88766709a6c9ac23508e31fb693a94c50293b108c357e1af1ce63654978c62b1",
          "disclosure": {
            "links": [],
            "revision": "disc-6046ee9650c1",
            "text": "Validate an existing owner-managed HTTPS origin against this instance. The address, route and certificate stay under the owner’s control; Gozar creates and deletes nothing."
          },
          "id": "map-adopted-origin",
          "instructions": "Configure DNS for https://app.example.com to reach your existing reverse proxy. Configure the proxy’s HTTPS listener for this exact hostname and port with a certificate the intended client trusts. If inbound routing is needed, forward only the proxy’s HTTPS port to that proxy, with access limited to the intended audience. Start the Gozar route and wait for its exact loopback gate target before setting the upstream. If the route uses a host-owned verifier, use only the upstream named by its owner. The proxy must preserve the request method, path and query and forward the Gozar challenge to the application. Allow streaming without buffering if the app requires it. From the intended client network, open the exact HTTPS origin and check the actual application. Gozar checks the application challenge and TLS from its observed vantage. The owner retains DNS records, the certificate, proxy settings, router rules and existing credentials. Stop in Gozar to withdraw its route and close any Gozar-owned gate. Remove in Gozar to forget its tracking record. The infrastructure administrator must retire any mapping that was added solely for this route.",
          "kind": "instructions",
          "label": "Map the existing HTTPS origin to Gozar",
          "step": {
            "actor": "administrator",
            "permission": {
              "id": "map-adopted-origin",
              "label": "Map the existing HTTPS origin to Gozar"
            },
            "verification": "host",
            "purpose": "configure"
          }
        }
      },
      "facts": [
        {
          "affectsConsent": true,
          "asOf": null,
          "group": "privacy",
          "id": "payload-readers",
          "known": true,
          "label": "Payload readers",
          "reason": null,
          "source": "adapter architecture: adapters/providers/own-address/definition.json#adapter.capabilities.traffic",
          "value": "Architecture classification: the owner-managed proxy may read payloads; its actual TLS termination and reader access have not been observed. Selecting this address does not grant Gozar authority over the proxy or its owner. This is not a live deployment observation."
        },
        {
          "affectsConsent": true,
          "asOf": null,
          "group": "privacy",
          "id": "payload-readers-deployment",
          "known": false,
          "label": "Actual deployment payload readers",
          "reason": "not-observed",
          "source": "gozar:catalog:no-deployment-observation",
          "value": null
        }
      ],
      "scope": {
        "actionDigest": "88766709a6c9ac23508e31fb693a94c50293b108c357e1af1ce63654978c62b1",
        "actionId": "map-adopted-origin",
        "configurationRevision": "3e7dea07-e88f-4dc0-b20a-f088e7d6b333",
        "disclosureRevision": "disc-6046ee9650c1",
        "draftId": "381988a7-599a-4bfa-bf7f-8fee57e6c445",
        "kind": "setup",
        "operation": {
          "id": "0311578d-c09e-47fc-8de7-94e3820964be",
          "revision": 3
        },
        "providerId": "own-address",
        "registryId": "registry-v1:49453e73de235fcb74699515d7c9ec4de9d72aa1a48cb419117227a0c3ee76ef",
        "scopeId": "868b7a8b7c8eb9c37e3da17cc093e7687b4f5229d5e0153dd7fc453608b26189"
      }
    },
    "digest": "88766709a6c9ac23508e31fb693a94c50293b108c357e1af1ce63654978c62b1",
    "disclosure": {
      "links": [],
      "revision": "disc-6046ee9650c1",
      "text": "Validate an existing owner-managed HTTPS origin against this instance. The address, route and certificate stay under the owner’s control; Gozar creates and deletes nothing."
    },
    "id": "map-adopted-origin",
    "instructions": "Configure DNS for https://app.example.com to reach your existing reverse proxy. Configure the proxy’s HTTPS listener for this exact hostname and port with a certificate the intended client trusts. If inbound routing is needed, forward only the proxy’s HTTPS port to that proxy, with access limited to the intended audience. Start the Gozar route and wait for its exact loopback gate target before setting the upstream. If the route uses a host-owned verifier, use only the upstream named by its owner. The proxy must preserve the request method, path and query and forward the Gozar challenge to the application. Allow streaming without buffering if the app requires it. From the intended client network, open the exact HTTPS origin and check the actual application. Gozar checks the application challenge and TLS from its observed vantage. The owner retains DNS records, the certificate, proxy settings, router rules and existing credentials. Stop in Gozar to withdraw its route and close any Gozar-owned gate. Remove in Gozar to forget its tracking record. The infrastructure administrator must retire any mapping that was added solely for this route.",
    "kind": "instructions",
    "label": "Map the existing HTTPS origin to Gozar",
    "step": {
      "actor": "administrator",
      "permission": {
        "id": "map-adopted-origin",
        "label": "Map the existing HTTPS origin to Gozar"
      },
      "verification": "host",
      "purpose": "configure"
    }
  },
  "resources": []
} as const
