// Ground truth is assigned by failure scenario, before the ranking algorithm runs.
const families = [
  {
    id: 'streaming-timeout',
    summary: 'Streaming playback upstream timeout after deployment',
    description: 'Streaming playback requests stall when the upstream video gateway returns ECONNRESET. Playback cannot resume after the deployment.',
    labels: ['streaming', 'upstream-timeout'],
    variants: [
      'Video playback stalls after upstream timeout at streaming gateway. ECONNRESET occurs.',
      'Streaming gateway ECONNRESET interrupts playback during deployment.',
      'Video sessions freeze because the upstream gateway exceeds its deadline.',
      'Playback requests timeout on the streaming gateway after a configuration change.',
      'ECONNRESET from the upstream streaming gateway stops playback.',
      'Delivery gateway resets connections before video sessions can start.',
    ],
    distractor: 'Streaming playback blocked by license authorization error. Video gateway returns HTTP 403 for expired content rights.',
  },
  {
    id: 'payments-authorization',
    summary: 'Payment checkout card authorization declined',
    description: 'Customer checkout payments fail because the payment processor rejects card authorization with invalid merchant credentials.',
    labels: ['payments', 'checkout'],
    variants: [
      'Payment processor authorizations rejected during checkout due to invalid merchant credentials.',
      'Checkout payments declined by card authorization provider; merchant credentials expired.',
      'Merchant authentication invalid and card payment rejected at checkout.',
      'Card authorization failure from payment processor after credential rotation.',
      'Payment authorization declines resolved by merchant credential renewal.',
      'Payment gateway refuses transaction credentials and checkout cannot complete.',
    ],
    distractor: 'Payment checkout card requests succeed but tax calculation displays the wrong currency conversion.',
  },
  {
    id: 'vpn-certificates',
    summary: 'VPN device certificate expired authentication failure',
    description: 'Employees cannot authenticate to corporate VPN because client device certificates have expired.',
    labels: ['vpn', 'certificates'],
    variants: [
      'VPN authentication denied after client device certificate expiry.',
      'Corporate VPN clients fail certificate validation after certificate expiration.',
      'Expired computer certificates prevent VPN authentication.',
      'Remote access VPN rejects devices with expired certificate.',
      'VPN certificate renewal restores corporate remote access.',
      'Client certificates expire and corporate remote access stops working.',
    ],
    distractor: 'VPN access disconnects due to intermittent wireless network packet loss. Device certificates are valid.',
  },
  {
    id: 'mail-queue',
    summary: 'Mail relay queue backlog and delayed email delivery',
    description: 'Outgoing email is delayed because the mail relay SMTP queue is saturated by deferred messages.',
    labels: ['email', 'smtp'],
    variants: [
      'SMTP mail relay queue saturated with deferred messages; delivery delayed.',
      'Outgoing email backlog grows while SMTP relay defers messages.',
      'Mail delivery blocked by saturated deferred-message queue.',
      'Email relay queue compaction restores outgoing SMTP delivery.',
      'Deferred emails fill outbound SMTP queue, causing delivery delays.',
      'Outgoing mail queues overloaded and messages wait hours to send.',
    ],
    distractor: 'Email delivery succeeds but incoming messages appear in the spam folder due to filter configuration.',
  },
  {
    id: 'database-storage',
    summary: 'Database replication stopped because disk storage is full',
    description: 'Database replica replication stops after the disk reaches full capacity. Storage pressure blocks write ahead log replay.',
    labels: ['database', 'storage'],
    variants: [
      'Database replica disk full; replication log replay stopped.',
      'Replication stops on database slave due to exhausted disk storage.',
      'Database write ahead log replay fails when replica volume reaches capacity.',
      'Database replication lag grows after replica disk fills.',
      'Freeing replica disk storage restores database replication.',
      'Replica volume filled and database change logs stopped being replayed.',
    ],
    distractor: 'Database replication lag occurs during a network partition while disk storage remains healthy and capacity is available.',
  },
  {
    id: 'dns-cache',
    summary: 'DNS resolver serves stale cache after record migration',
    description: 'DNS resolution returns obsolete IP addresses after record migration because the caching resolver retains an expired record.',
    labels: ['dns', 'resolver'],
    variants: [
      'DNS caching resolver returns stale IP record after migration.',
      'Old IP addresses returned by DNS resolver because migrated record is cached.',
      'Nameserver cache retains obsolete DNS record after change.',
      'DNS resolver cache flush restores migrated address resolution.',
      'DNS traffic routes to old IP after stale cache from record migration.',
      'Name resolution directs clients to retired hosts until cached entries expire.',
    ],
    distractor: 'DNS resolver answers correctly but TLS hostname verification fails because the website certificate is invalid.',
  },
];

// Distinct failure causes, paraphrases and hard negatives sharing terminology.
const extraFamilies = [
  ['api-rate-limit', 'API rate limit rejects requests', ['api', 'rate-limit'],
    'API gateway returns HTTP 429 after request quota is exhausted.',
    'Clients receive too many requests errors because the API throttle limit was reached.',
    'Request traffic exceeds the gateway quota and calls are rejected.',
    'API gateway returns HTTP 503 when its backend service is unavailable; quota remains available.'],
  ['kubernetes-oom', 'Kubernetes container killed by memory limit', ['kubernetes', 'memory'],
    'Pods restart with OOMKilled because containers exceed their memory limit.',
    'Container processes terminate after reaching the configured RAM allowance.',
    'Kubernetes workload restarts repeatedly due to memory exhaustion.',
    'Kubernetes pods restart due to a failing liveness probe while memory is healthy.'],
  ['tls-expiry', 'TLS certificate expiration breaks HTTPS', ['tls', 'certificates'],
    'HTTPS handshake fails because the server certificate has expired.',
    'Browsers reject the website because its SSL certificate validity period ended.',
    'Renewal of an expired server certificate restores encrypted connections.',
    'HTTPS handshake fails because the client presents an incompatible cipher suite; certificate is valid.'],
  ['cache-eviction', 'Redis cache evictions cause latency spike', ['redis', 'cache'],
    'Redis memory pressure forces key eviction and increases cache misses.',
    'Application requests slow down when Redis evicts cached entries due to RAM exhaustion.',
    'Cache hit rate collapses because the Redis memory ceiling is reached.',
    'Redis requests time out because of a network partition, with no key eviction.'],
  ['queue-consumer', 'Message queue consumer stalled', ['queue', 'messaging'],
    'Kafka consumer group stops advancing offsets after a consumer deadlock.',
    'Event processing backlog grows because Kafka workers are stuck waiting on locks.',
    'Consumer offsets no longer advance after the message processing thread locks up.',
    'Kafka consumer lag increases during planned high traffic but offsets keep advancing.'],
  ['sso-clock', 'SSO login fails due to clock skew', ['sso', 'authentication'],
    'SAML assertion rejected because identity provider clock differs from service provider.',
    'Single sign-on fails with assertion not yet valid due to unsynchronized clocks.',
    'Correcting NTP time drift restores SAML authentication.',
    'SSO login fails because the account is disabled; clocks are synchronized.'],
  ['backup-permission', 'Database backup lacks storage permissions', ['backup', 'permissions'],
    'Scheduled backup fails with access denied when writing to object storage.',
    'Backup job cannot upload database snapshot because its storage role lacks write access.',
    'Restoring bucket write permission allows backup snapshots to complete.',
    'Backup upload fails because the storage bucket is full, with permissions intact.'],
  ['search-index', 'Search index stale after ingestion failure', ['search', 'indexing'],
    'Search results omit recent documents because indexing pipeline ingestion stopped.',
    'New records cannot be found after the search index worker stopped consuming events.',
    'Replaying failed indexing events restores missing search documents.',
    'Search results rank old documents first despite all new records being indexed.'],
  ['filesystem-inodes', 'Filesystem runs out of inodes', ['filesystem', 'storage'],
    'File creation fails with ENOSPC because all filesystem inodes are allocated.',
    'Disk has free bytes but cannot create files after inode exhaustion.',
    'Removing excessive tiny files frees inode capacity and restores writes.',
    'File creation fails because disk byte capacity is exhausted, with spare inodes.'],
  ['webhook-signature', 'Webhook signature rejected after key rotation', ['webhook', 'security'],
    'Incoming webhook HMAC validation fails after signing secret rotation.',
    'Event callbacks rejected because receiver uses an obsolete webhook signing key.',
    'Updating the webhook verification secret restores callback delivery.',
    'Webhook delivery fails due to DNS lookup failure before signature validation.'],
  ['deployment-rollback', 'Deployment fails due to incompatible database schema', ['deployment', 'database'],
    'New service version crashes because a required database migration was not applied.',
    'Application rollout fails when code queries columns absent from the database schema.',
    'Applying the missing schema migration restores the deployed application.',
    'Deployment fails because a container image cannot be downloaded; schema is compatible.'],
  ['wifi-dhcp', 'WiFi clients cannot obtain IP address', ['wifi', 'dhcp'],
    'Wireless clients connect but DHCP pool exhaustion prevents IP lease allocation.',
    'Devices cannot receive network addresses because the DHCP lease pool is depleted.',
    'Expanding the DHCP address pool restores wireless connectivity.',
    'Wireless clients disconnect because access point signal strength is low; DHCP leases are available.'],
  ['printer-driver', 'Printer jobs fail due to driver incompatibility', ['printer', 'driver'],
    'Print spooler rejects jobs after an incompatible printer driver update.',
    'Documents remain unprinted because the installed print driver cannot process the format.',
    'Reverting the printer driver restores spooler job processing.',
    'Printer jobs fail because the paper tray is empty; print driver works.'],
  ['object-storage', 'Object storage requests fail due to regional outage', ['object-storage', 'availability'],
    'Object downloads fail with service unavailable during a regional storage outage.',
    'Applications cannot fetch blobs because the regional storage endpoint is down.',
    'Failover to another region restores object retrieval during storage outage.',
    'Object storage requests return access denied due to invalid credentials, with region healthy.'],
  ['mobile-crash', 'Mobile app crashes on malformed push notification', ['mobile', 'notifications'],
    'Mobile application crashes when processing push payload with missing fields.',
    'Unexpected notification JSON causes the phone app to terminate.',
    'Guarding invalid push payloads prevents mobile client crashes.',
    'Mobile app crashes on camera access due to denied device permission.'],
  ['analytics-lag', 'Analytics dashboard delayed by ETL dependency', ['analytics', 'etl'],
    'Dashboard data remains stale because a required ETL upstream job failed.',
    'Reporting pipeline cannot refresh metrics after an upstream transformation failure.',
    'Retrying the failed ETL dependency restores dashboard freshness.',
    'Dashboard metrics appear wrong because the calculation formula changed; ETL is current.'],
  ['disk-encryption', 'Laptop fails to unlock encrypted disk', ['hardware', 'encryption'],
    'Endpoint startup is blocked because disk encryption recovery key is unavailable.',
    'Laptop cannot boot past encrypted volume recovery prompt without recovery key.',
    'Providing the valid recovery key unlocks the encrypted drive.',
    'Laptop fails to start because battery is depleted; encryption is working.'],
  ['load-balancer', 'Load balancer sends traffic to unhealthy targets', ['load-balancer', 'network'],
    'Traffic reaches failed backend instances because load balancer health checks are misconfigured.',
    'Requests fail intermittently as unhealthy servers remain in the target pool.',
    'Correcting health check paths removes failed backends and restores service.',
    'Load balancer returns errors because all healthy targets reached capacity.'],
].map(([id, summary, labels, description, ...details]) => ({
  id, summary, labels, description, variants: details.slice(0, 2).concat(description), distractor: details[2],
}));
families.push(...extraFamilies);

const extraLabels = [
  'VIP', 'urgent', 'customer-facing', 'internal', 'production', 'staging', 'hardware',
  'access', 'support', 'finance', 'calendar', 'inventory', 'incident-review', 'monitoring',
  'alerting', 'latency', 'timeout', 'availability', 'performance', 'configuration',
  'rollout', 'rollback', 'maintenance', 'integration', 'platform', 'backend', 'frontend',
  'linux', 'windows', 'macos', 'android', 'ios', 'cloud', 'on-prem', 'networking',
  'observability', 'metrics', 'logging', 'authentication', 'authorization', 'compliance',
  'billing', 'data-pipeline', 'replication', 'recovery', 'capacity', 'connectivity',
  'regional', 'customer-impact', 'automation', 'security', 'endpoint', 'mobile',
  'service-desk', 'infrastructure', 'operations', 'database', 'testing', 'regression',
  'certificate-renewal', 'version-upgrade', 'third-party', 'vendor', 'proxy', 'firewall',
  'routing', 'packet-loss', 'service-account', 'credentials', 'session', 'token',
  'data-quality', 'synchronization', 'office', 'remote-work', 'escalation', 'follow-up',
];
const labelCatalog = [...new Set([...families.flatMap(family => family.labels), ...extraLabels])];

const neutralIncidents = [
  { summary: 'Office badge reader battery low', description: 'The badge reader at the entrance needs a replacement battery.', labels: ['hardware', 'VIP'] },
  { summary: 'Printer paper feed jam', description: 'The printer cannot feed paper from tray two because a roller is obstructed.', labels: ['printer'] },
  { summary: 'Payroll export column mapping', description: 'The payroll export spreadsheet uses the wrong column order for expense codes.', labels: ['finance', 'VIP'] },
  { summary: 'Mobile camera permission denied', description: 'The photo upload screen cannot access the camera until permission is enabled.', labels: ['mobile', 'access'] },
  { summary: 'Room booking calendar overlap', description: 'Meeting room reservations contain duplicate calendar entries.', labels: ['calendar'] },
  { summary: 'Inventory barcode scanner misreads', description: 'Warehouse scanner reads the wrong SKU when labels are scratched.', labels: ['inventory', 'support'] },
];

function makeTicket(index, details, options = {}) {
  const status = options.status ?? 'done';
  const project = ['ITO', 'ITS', 'PLAT', 'NET', 'SEC', 'DATA'][index % 6];
  // A stable, varied timeline intentionally includes some much older incidents.
  const created = options.created ?? new Date(Date.UTC(2024, 0, 1) + index * 60000).toISOString();
  return {
    id: String(index),
    key: project + '-' + index,
    fields: {
      summary: details.summary,
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: details.description }] }] },
      labels: details.labels ?? [],
      created,
      project: { id: project, key: project, name: project },
      issuetype: options.type ?? { id: project === 'ITS' ? '20002' : '10002', name: '[System] Incident' },
      status: { name: status === 'done' ? 'Completed' : 'Open', statusCategory: { key: status } },
    },
  };
}

export function createAccuracyDataset(chronology = 'mixed', {
  ticketCount = 1000, labelCount = 100, queryCount = 32, otherTicketCount = 0,
} = {}) {
  const tickets = [];
  const groundTruth = new Map();
  const labels = labelCatalog.slice(0, labelCount);
  while (labels.length < labelCount) labels.push('team-' + (labels.length + 1));
  const allowedLabels = new Set(labels);
  const sites = ['Europe', 'Asia Pacific', 'North America', 'South America', 'Australia', 'UK'];
  const contexts = ['after a scheduled change', 'during peak traffic', 'during routine monitoring', 'reported by a customer', 'during overnight operations'];
  function add(details, options = {}) {
    const index = tickets.length;
    const ticket = makeTicket(index + 1, {
      ...details,
      labels: [...new Set((details.labels ?? []).filter(label => allowedLabels.has(label)))],
    }, options);
    tickets.push(ticket);
    return ticket;
  }

  // Every family has independently labeled relevant incidents and unresolved lookalikes.
  for (const [familyIndex, family] of families.entries()) {
    const relevantCount = 3 + familyIndex % 7;
    const relevant = Array.from({ length: relevantCount }, (_, index) => {
      const description = family.variants[index % family.variants.length];
      return add({
        summary: description.split('.')[0],
        description: description + ' Observed in ' + sites[(familyIndex + index) % sites.length] + ' ' + contexts[index % contexts.length] + '.',
        labels: index % 4 === 0 ? family.labels : index % 4 === 1 ? [] : index % 4 === 2 ? ['VIP'] : [family.labels[0], 'production'],
      });
    });
    groundTruth.set(family.id, relevant.map(ticket => ticket.key));
    add(family, { status: 'new' });
  }

  // Include near misses, unrelated domains, and varied labels without inventing relevance.
  const backgroundStart = tickets.length;
  while (tickets.length < ticketCount) {
    const index = tickets.length;
    const family = families[index % families.length];
    const neutral = neutralIncidents[Math.floor(index / 3) % neutralIncidents.length];
    const details = index % 3 !== 0
      ? { summary: family.distractor.split('.')[0], description: family.distractor, labels: family.labels }
      : neutral;
    add({
      ...details,
      description: details.description + ' Reported in ' + sites[index % sites.length] + ' ' + contexts[Math.floor(index / 7) % contexts.length] + '. Reference ' + index + '.',
      labels: index % 11 === 0 ? [] : [...details.labels, labels[index % labels.length], labels[Math.floor(index / 9) % labels.length]],
    }, { status: index % 13 === 0 ? 'new' : 'done' });
  }

  // Ensure every requested label actually occurs in the incident corpus.
  const presentLabels = new Set(tickets.flatMap(ticket => ticket.fields.labels));
  const missingLabels = labels.filter(label => !presentLabels.has(label));
  for (const [index, label] of missingLabels.entries()) {
    const ticket = tickets[backgroundStart + index % (ticketCount - backgroundStart)];
    ticket.fields.labels.push(label);
  }

  // Non-incident lookalikes exercise the work-type eligibility filter.
  const types = ['Service Request', 'Problem', 'Change', 'Task', 'Bug'];
  for (let index = 0; index < otherTicketCount; index++) {
    const family = families[index % families.length];
    add(family, { type: { id: String(30000 + index % types.length), name: types[index % types.length] } });
  }

  // Seeded permutation behaves correctly at arbitrary corpus sizes, preserving unique dates.
  const positions = Array.from({ length: tickets.length }, (_, index) => index);
  if (chronology === 'mixed') {
    let seed = 20261219;
    for (let index = positions.length - 1; index > 0; index--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const swap = seed % (index + 1);
      [positions[index], positions[swap]] = [positions[swap], positions[index]];
    }
  }
  for (const [index, ticket] of tickets.entries()) {
    ticket.fields.created = new Date(Date.UTC(2024, 0, 1) + positions[index] * 60000).toISOString();
  }

  const queries = Array.from({ length: queryCount }, (_, index) => {
    const cycle = Math.floor(index / (families.length + 1));
    const position = index % (families.length + 1);
    const family = families[position % families.length];
    const mode = (position + cycle) % 5;
    const details = mode === 1 ? { ...family, labels: [] }
      : mode === 2 ? { ...family, labels: ['VIP', 'production'] }
      : mode === 3 ? { ...family, summary: family.variants[0], description: family.variants[1], labels: [] }
      : mode === 4 ? { ...family, labels: ['finance'] }
      : family;
    const noMatch = position === families.length;
    const absentIncidents = [
      ['Optical calibration mismatch', 'Spectrometer calibration sensor reports unexpected wavelength deviation.'],
      ['Elevator emergency brake malfunction', 'Lift emergency brake actuator fails its mechanical inspection.'],
      ['Laboratory freezer temperature excursion', 'Cryogenic sample freezer temperature exceeds the containment threshold.'],
      ['Building sprinkler valve fault', 'Fire suppression sprinkler valve fails hydrostatic inspection.'],
      ['Satellite antenna alignment drift', 'Antenna positioning mechanism loses orbital tracking alignment.'],
    ];
    const [absentSummary, absentDescription] = absentIncidents[cycle % absentIncidents.length];
    const current = makeTicket(tickets.length + index + 1, noMatch ? {
      summary: absentSummary,
      description: absentDescription,
      labels: labels.includes('VIP') ? ['VIP'] : [],
    } : { ...details, labels: details.labels.filter(label => allowedLabels.has(label)) }, {
      status: 'new', created: '2026-12-01T00:00:00Z',
    });
    return {
      id: noMatch ? 'no-relevant-history-' + index : family.id + '-' + mode + '-' + index,
      current,
      expectedKeys: noMatch ? [] : groundTruth.get(family.id),
    };
  });

  return {
    tickets, queries,
    dataset: {
      version: 'expanded-v1', incidents: ticketCount, otherTickets: otherTicketCount,
      labels: new Set(tickets.flatMap(ticket => ticket.fields.labels)).size,
      labelVocabulary: labels, incidentFamilies: families.length,
      spaces: [...new Set(tickets.map(ticket => ticket.fields.project.key))],
      workTypes: [...new Set(tickets.map(ticket => ticket.fields.issuetype.name))],
      statuses: [...new Set(tickets.map(ticket => ticket.fields.status.name))],
      seed: 20261219,
    },
  };
}
