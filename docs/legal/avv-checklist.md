> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# Processor agreement checklist (Art. 28 GDPR): hosted model provider and hosting provider

Use one copy per processor. [Art. 28 GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj). Mark each item: met / open / not applicable, with the clause number in the contract. Applies whenever personal data may reach the provider. The **private route** (company-hosted inference) involves no model provider, but any hosting of the Pin server and database is a processor relationship.

## A. Basics

- [ ] Role determined: **[Company]** controller, provider processor (check whether the provider claims controller status for its own purposes, e.g. abuse monitoring, training; then Art. 26/6 analysis needed)
- [ ] Contract in writing (also electronic), binding on the provider (Art. 28(3))
- [ ] Subject matter, duration, nature and purpose, data types, data subject categories stated (Art. 28(3))
- [ ] Documented instructions only; provider must notify if an instruction infringes GDPR (Art. 28(3)(a), (h))

## B. Mandatory content (Art. 28(3)(a) to (h))

- [ ] (a) Processing on documented instructions, including for transfers
- [ ] (b) Confidentiality commitments of personnel
- [ ] (c) Art. 32 security measures, attached as annex (compare with `toms.md`)
- [ ] (d) Sub-processor conditions (below)
- [ ] (e) Assistance with data subject requests
- [ ] (f) Assistance with Art. 32 to 36 (security, breach, DPIA, prior consultation)
- [ ] (g) Deletion or return at end of services, and deletion confirmation
- [ ] (h) Audit and inspection rights, information needed to prove compliance

## C. Model provider specifics

- [ ] **No training** on prompts, files or outputs, stated contractually (not only a product setting)
- [ ] Provider retention of prompts/outputs (abuse monitoring, logs): period **[ ]**, zero-retention option **[ ]**; reconcile with Pin's 90-day chat default and the statement that Pin deletion does not reach provider logs
- [ ] Human review of content by provider staff: excluded or limited **[ ]**
- [ ] Region/data residency available and configured **[EU region?]**
- [ ] Authentication keys and per-tenant isolation; no shared prompt cache across customers
- [ ] Data returned (embeddings, files) deletable on request
- [ ] Incident notification period **[ ]** hours (to support Art. 33 72 hours)
- [ ] Provider terms vs DPA hierarchy; right to change terms unilaterally excluded or notified
- [ ] Registry entry in Pin names the exact route, region and contract reference

## D. Hosting provider specifics

- [ ] Server location **[country, data centre]**; backups location
- [ ] Physical and logical access limitations; provider staff access to volumes
- [ ] Disk/volume encryption and key control **[who holds keys]**
- [ ] Backup and restore support; deletion at contract end
- [ ] Network: TLS termination, firewall, management access
- [ ] Certifications supplied (e.g. ISO 27001, SOC 2) with scope **[ ]**

## E. Sub-processors

- [ ] List with names, locations, purposes **[attach]**
- [ ] Prior specific or general written authorisation with notice period **[ ]** and objection right
- [ ] Flow-down of the same obligations (Art. 28(4))
- [ ] Provider remains liable for sub-processors

## F. Transfer impact notes (Chapter V, Art. 44 to 49)

1. Is any personal data accessible from or stored in a third country (including remote access, support, sub-processors)? **[yes/no, countries]**
2. Transfer mechanism: adequacy decision (check current list and, for the US, the provider's EU-US Data Privacy Framework certification and its status), standard contractual clauses (Implementing Decision (EU) 2021/914) plus module selection, or other.
3. If SCCs: transfer impact assessment per the EDPB Recommendations 01/2020 (supplementary measures): assess third-country law and practice (government access), provider's transparency and challenge commitments, and technical measures.
4. Technical measures that Pin supports (designed; **planned** where noted): private route avoiding transfer altogether; local screening and masking before sending (planned) to reduce personal data in the transfer; admin can set `block` for categories; no cross-conversation pseudonym vault. Masking is not anonymisation and does not remove the transfer assessment.
5. Record conclusion and review date **[ ]**; re-check when the DPF status, SCCs or provider structure change. Counsel to confirm the current position; do not rely on this checklist for the legal status of any adequacy decision.

## G. Costs and non-GDPR contract points (not legal, for procurement)

- [ ] Price and data-use terms consistent with the owner budget rules; provider cost reports are not used as per-employee performance data
- [ ] Liability, exit assistance, termination on loss of compliance

## Placeholder list

| Placeholder | Fill with |
|---|---|
| `[Provider legal name, address]` | Contract party |
| `[Contract and DPA reference, date]` | Document ids |
| `[Region / data centre]` | Processing location |
| `[Sub-processor list URL / annex]` | Current list |
| `[Retention at provider]` | Period and basis |
| `[Transfer mechanism]` | Adequacy, SCC module, DPF |
| `[TIA reference]` | Assessment document |
| `[Security contact / breach contact]` | Named contacts |
| `[Audit rights procedure]` | Notice, scope |
| `[DPO sign-off, date]` | Approval |
