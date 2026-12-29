> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# Betriebsvereinbarung über Einführung und Nutzung des KI-Clients „Pin“ (Entwurf)

zwischen **[Unternehmen]** (Arbeitgeberin) und dem **[Betriebsrat]** (Betriebsrat) für **[Standort/Betrieb]**.

Stand: Entwurf vom 2026-10-04, Pin-Version **[Version]**. Dieser Entwurf beschreibt, was Pin technisch vorsieht. Nicht alle Funktionen sind zum Zeitpunkt des Entwurfs implementiert; der Stand ist in Anlage 2 (TOM-Übersicht, siehe `toms.md`) mit „umgesetzt" oder „geplant" zu kennzeichnen. Vor Abschluss ist für jede Funktion der Umsetzungsstand zu bestätigen.

> **Hinweis an die Rechtsberatung (Rechtsgrundlage, § 26 BDSG, EuGH C-34/21).** Der EuGH hat mit Urteil vom 30.03.2023 (C-34/21, Hauptpersonalrat Lehrer) entschieden, dass eine nationale Vorschrift, die inhaltlich § 26 Abs. 1 Satz 1 BDSG entspricht und nur die Erforderlichkeit wiederholt, keine „spezifischere Vorschrift" im Sinne von Art. 88 Abs. 1 und 2 DSGVO ist. Ob und in welchem Umfang eine Betriebsvereinbarung als „Kollektivvereinbarung" (Art. 88 Abs. 1 DSGVO, § 26 Abs. 4 BDSG) Rechtsgrundlage sein kann, ist zu klären. Die Betriebsvereinbarung muss dafür geeignete und besondere Maßnahmen zur Wahrung der menschlichen Würde, der berechtigten Interessen und der Grundrechte der Beschäftigten enthalten, insbesondere zu Transparenz, Übermittlung und Überwachungssystemen (Art. 88 Abs. 2 DSGVO). Dieser Entwurf enthält solche Maßnahmen (§§ 3 bis 10), **garantiert aber nicht**, dass sie genügen. Zu entscheiden ist: (a) ob die Verarbeitung zusätzlich oder allein auf Art. 6 Abs. 1 lit. b oder f DSGVO gestützt wird, (b) ob die Betriebsvereinbarung als zusätzliche Grundlage dienen soll, (c) die Dokumentation der Erforderlichkeit in der DSFA (`dpia-draft.md`). Quellen: [Art. 88 DSGVO](https://eur-lex.europa.eu/eli/reg/2016/679/oj), [§ 26 BDSG](https://www.gesetze-im-internet.de/bdsg_2018/__26.html), [§ 87 BetrVG](https://www.gesetze-im-internet.de/betrvg/__87.html), [Urteil C-34/21](https://curia.europa.eu/juris/liste.jsf?num=C-34/21).

---

## Präambel

Die Arbeitgeberin führt den KI-Client „Pin" (Chat, Dokumentenarbeit, Anwendungsunterstützung, Agenten) als unternehmensverwaltetes Werkzeug ein. Ziel ist die Unterstützung der Arbeit der Beschäftigten, nicht deren Überwachung. Beide Seiten stimmen darin überein, dass Pin nicht zur Leistungs- oder Verhaltenskontrolle verwendet wird. Pin ist ein technisches System, das zur Überwachung **geeignet** sein kann (§ 87 Abs. 1 Nr. 6 BetrVG); diese Vereinbarung begrenzt diese Eignung durch technische und organisatorische Vorgaben.

## § 1 Gegenstand und Geltungsbereich

1. Diese Vereinbarung regelt Einführung, Betrieb und Nutzung von Pin (Web-Client, Mac-Client, Server, Schnittstellen, Agenten und Zeitpläne) einschließlich der Verarbeitung personenbezogener Daten der Beschäftigten.
2. Sie gilt für alle Beschäftigten im Sinne von § 5 BetrVG des Betriebs **[Standort/Betrieb]**, die Pin nutzen oder deren Daten in Pin verarbeitet werden. Leitende Angestellte: **[zu klären]**.
3. Sie gilt für die Pilotgruppe **[Pilotgruppe]** im Zeitraum **[Pilotzeitraum]** und danach für den Wirkbetrieb nur, wenn die Parteien dies schriftlich bestätigen (§ 12).
4. Nicht erfasst sind Systeme Dritter, die über Pin angebunden werden; für sie gelten eigene Regelungen **[ggf. Verweis]**.
5. Begriffe: *Gewöhnliche Chats* sind Unterhaltungen ohne kontrollierten Anwendungsfall. *Kontrollierte Datensätze* sind Ergebnisse von Läufen, die einem genehmigten GxP-Anwendungsfall zugeordnet sind (Quellen, Entwürfe, Freigaben, Befehle, Nachweise). *Trail* ist das manipulationsgeschützte Ereignisprotokoll von Pin. *Rollen* sind Admin, Datenschutz, Recht und Prüfer (§ 6).

## § 2 Zweckbestimmung

1. Pin dient ausschließlich: (a) der Unterstützung bei Texten, Dokumenten und Recherche, (b) der Vorbereitung von Entwürfen und Vorschlägen für kontrollierte Prozesse, die ein Mensch freigibt, (c) dem Nachweis kontrollierter Vorgänge (Trail, Freigaben), (d) der Sicherheit, dem Betrieb und der Kostenkontrolle des Systems.
2. Jede andere Verwendung der Daten, insbesondere zur Leistungs- oder Verhaltensbeurteilung, für Personalentscheidungen oder für Disziplinarmaßnahmen, ist ausgeschlossen (§ 3).
3. Die Nutzung von Pin ist **[freiwillig / verpflichtend für ...]**; Beschäftigten entstehen aus Nichtnutzung keine Nachteile **[zu klären]**.

## § 3 Verbot der Leistungs- und Verhaltenskontrolle

1. Pin und seine Daten werden nicht zur Leistungs- oder Verhaltenskontrolle eingesetzt. Erkenntnisse aus Pin-Daten dürfen nicht für arbeitsrechtliche Maßnahmen verwendet werden. Ein Verstoß begründet ein Verwertungsverbot **[Formulierung und Reichweite durch Rechtsberatung zu prüfen]**.
2. **Technische Sicherungen.** Pin ist so ausgelegt, dass Folgendes gilt (Umsetzungsstand je Punkt in Anlage 2):
   a. Es gibt **keinen Transkript-Browser für Admins**. Die Admin- oder Prüferrolle allein verschafft keinen Zugriff auf Inhalte gewöhnlicher Chats. Inhalte gewöhnlicher Chats gehören den Teilnehmenden.
   b. Auswertungen zur Nutzung werden nur **aggregiert** nach Anwendungsfall oder Gruppe ausgewiesen, mit einer **Mindestgruppengröße (Cohort-Schwelle) von [n, Vorschlag: 10]**; unterhalb der Schwelle wird nichts angezeigt.
   c. Es gibt **keine Rankings** und keine Produktivitäts- oder Leistungsbewertungen einzelner Beschäftigter, keine Namenslisten nach Nutzungshäufigkeit, Prompt-Anzahl oder Kosten.
   d. Kontrollierter Zugriff auf Inhalte (Prüfung kontrollierter Läufe, Audit) ist nur zweckgebunden, auf zugewiesene Vorgänge begrenzt und wird selbst im Trail protokolliert.
   e. Das Budget wird nicht zur Bewertung verwendet (§ 10).
   f. Der Trail enthält keine Inhalte gewöhnlicher Chats im Klartext (Zielzustand: verschlüsselte Nutzlast je Unterhaltung; siehe § 5).
3. Die Arbeitgeberin richtet keine Funktion ein, die den Grundsätzen des Abs. 2 widerspricht, ohne diese Vereinbarung zu ändern (§ 12).
4. Der Betriebsrat kann die Einhaltung durch Einsicht in die Systemkonfiguration, die Rollenzuweisung und die zugehörigen Trail-Ereignisse prüfen (nicht in Chat-Inhalte) und hierfür einen Sachverständigen nach § 80 Abs. 3 BetrVG hinzuziehen **[Kostenregelung]**.

## § 4 Datenkategorien

| Kategorie | Betroffene Daten | Betroffene Personen | Zweck |
|---|---|---|---|
| Kontodaten | Opake Nutzer-ID, Name, dienstliche E-Mail, Arbeitsbereich, Rollen | Nutzende | Anmeldung, Berechtigung |
| Gewöhnliche Chats | Eingaben, Antworten, hochgeladene Texte; Inhalte können beiläufig personenbezogene Daten Dritter enthalten | Nutzende, Dritte | Arbeitsunterstützung (§ 2) |
| Dokumente und Quellen | Aufbewahrte Dokumente, Auszüge, Zitate | Autoren, Genannte | Dokumentenarbeit |
| Kontrollierte Datensätze | Quellen, Entwürfe, Freigaben (Person, Zeitpunkt, Grund), Befehlsergebnisse, Nachweise | Beteiligte | GxP-Nachweis, Rechtspflicht |
| Trail | Ereignis-Metadaten, opake IDs, Zeitstempel, Hashwerte; Zielzustand: keine Inhalte gewöhnlicher Chats | Handelnde | Integrität, Nachweis, Sicherheit |
| Agenten und Zeitpläne | Konfiguration, Zeitplan-Ledger (gelaufen, übersprungen, verpasst), Ergebnisse als Entwürfe/Vorschläge | Eigentümer | § 8 |
| Budget und Kosten | Reservierungen und Abrechnung je Arbeitsbereich, Team, Einzelperson | Nutzende | Kostenkontrolle (§ 10) |
| Betriebsdaten | Sicherheits- und Betriebslogs ohne Inhalt und ohne Anfragetext | Nutzende | Betrieb, Sicherheit |
| Screening-Metadaten | Scanner-Version, Anzahl erkannter Entitäten, Aktion (warnen, maskieren, blockieren); nie die Rohwerte | Nutzende | § 9 |

Besondere Kategorien (Art. 9 DSGVO, z. B. Gesundheitsdaten): Pin ist nicht für Patientendaten bestimmt; Nutzende geben solche Daten nicht ein, sofern **[Unternehmen]** dies nicht ausdrücklich für einen genehmigten Anwendungsfall regelt **[zu klären]**.

## § 5 Speicherfristen

1. Für jede Datenklasse gilt die Frist der folgenden Tabelle. Die Werte sind Voreinstellungen; Abweichungen bedürfen einer Änderung nach § 12 oder der Zustimmung des Betriebsrats.

| Datenklasse | Frist (Voreinstellung) | Wer kann ändern | Ablauf |
|---|---|---|---|
| Gewöhnliche Chats | **90 Tage** ab letzter Aktivität | Admin legt Grenzen fest (Vorschlag Minimum **[7]** Tage, Maximum **[365]** Tage); Nutzende dürfen **nur verkürzen**, nie verlängern | Löschung; im Trail bleibt ein inhaltsfreier Löschvermerk |
| Kontrollierte Datensätze | Nach dem **GxP-Aufbewahrungsplan der/des [Qualitätsverantwortlichen]**: **[Aufbewahrung GxP]**; Pin liefert keinen Standardzeitraum | Nur Qualitätsverantwortliche mit Begründung und zweiter Person; nie Nutzende | Archivierung, danach geprüfte Aussonderung durch zwei Personen |
| Trail | Mindestens so lange wie der längste erfasste kontrollierte Datensatz; Metadaten gewöhnlicher Chats: **[2 Jahre]** | Qualität | Archivierung bzw. geprüfte Aussonderung |
| Agenten-/Zeitplan-Ergebnisse | Gewöhnlich: 90 Tage; kontrolliert: nach GxP-Plan | wie Chats bzw. kontrolliert | wie dort |
| Hochgeladene Quellen | Wie der zugehörige Chat oder Lauf | wie dort | gemeinsam mit Auszügen |
| Betriebs- und Suchlogs (ohne Inhalt) | **30 Tage** | Admin (7 bis 90 Tage) | Löschung |
| Backups | **30 Tage**, höchstens 35 | Betrieb | rollierende Löschung; nach Wiederherstellung wird das Löschprotokoll erneut angewandt |
| **Rechtliche Sperre (Legal Hold)** | bis zur Aufhebung | nur die Rolle Recht | setzt Fristen für den erfassten Umfang aus |

2. **Rangfolge:** Rechtliche Sperre vor kontrolliertem Aufbewahrungsplan vor Arbeitsbereichsgrenzen vor Nutzerwahl (nur kürzer, nur gewöhnliche Chats). Nutzende können kontrollierte Datensätze weder löschen noch verkürzen. Löscht eine Person einen Chat, aus dem ein kontrollierter Lauf entstand, bleiben dessen Quellen, Entwürfe und Nachweise bestehen; Pin weist darauf hin.
3. **Verschlüsselung und Löschung (Zielzustand).** Inhalte werden je Unterhaltung mit einem eigenen Schlüssel verschlüsselt. Löschung erfolgt durch Zerstören des Schlüssels („Krypto-Löschung"); die Trail-Kette bleibt prüfbar. Pin sagt dazu nur: Inhalt ist nicht wiederherstellbar, sobald Schlüssel und Schlüssel-Backups vernichtet sind. Kontrollierte Datensätze behalten ihre Schlüssel bis zur geprüften Aussonderung. Löschung erreicht keine Backups außerhalb der Backup-Frist, keine Protokolle externer Modellanbieter und keine bei ihnen gespeicherten Daten, soweit der Vertrag das nicht regelt (§ 9).
4. Absenkung einer Höchstfrist wird erst nach Auswirkungsvorschau (Anzahl je Klasse), Begründung und einer Schonfrist von **[7]** Tagen wirksam. Der Betriebsrat wird vorab informiert **[Frist]**.
5. **Umsetzungsstand:** Ablauf und Löschung nach Fristen sind zum Entwurfszeitpunkt **nicht implementiert**. Die Frist von 90 Tagen darf erst als zugesagt gelten, wenn die Funktion in Anlage 2 als „umgesetzt" geführt wird.

## § 6 Zugriffsrechte und Rollen

1. Zugriff wird bei jeder Operation serverseitig anhand der angemeldeten Identität und der Rolle geprüft. Angaben des Clients, Modellausgaben oder Freigabe-Schalter der Oberfläche sind keine Berechtigung.

| Rolle | Darf | Darf nicht |
|---|---|---|
| **Nutzende** | Eigene Chats lesen, verkürzen, löschen, exportieren; eigene Agenten und Zeitpläne vorschlagen; Auskunft zu eigenen Daten | Kontrollierte Datensätze löschen; Inhalte anderer sehen |
| **Admin** | Arbeitsbereich, Richtlinien, Modellrouten, Budgets, Aufbewahrungsgrenzen konfigurieren (mit Begründung, teils Zweitfreigabe); Zeitpläne und Agenten freigeben, wenn es nicht seine eigenen sind | Chat-Inhalte lesen (kein Transkript-Browser); Rankings oder Leistungsauswertungen; Rechtliche Sperren setzen; eigene Vorschläge selbst freigeben; Zeitpläne still umhängen |
| **Datenschutz** (`privacy`, getrennt von Admin; **[Datenschutzrolle]**) | Betroffenenanfragen bearbeiten, Treffer **nur als Metadaten und Anzahlen** (IDs, Klassen, Daten) suchen, Löschentscheidungen mit Begründung und zweiter Person | Inhalte lesen, außer durch zweckgebundenen, von einer zweiten Person freigegebenen und protokollierten Zugriff; Konfiguration ändern |
| **Recht** (`legal`; **[Rechtsrolle]**) | Rechtliche Sperren anlegen und aufheben (mit Begründung, protokolliert) | Inhalte lesen; Betroffenenanfragen entscheiden; Konfiguration ändern |
| **Prüfer** (Reviewer) | Zugewiesene kontrollierte Läufe prüfen, freigeben oder ablehnen (mit Begründung, erneuter Anmeldung); Prüfer müssen von der anfordernden Person verschieden sein | Gewöhnliche Chats sehen; nicht zugewiesene Läufe sehen |
| **Qualität** | Aufbewahrungspläne für kontrollierte Datensätze, geprüfte Aussonderung (zwei Personen) | Gewöhnliche Chats sehen |

2. Kleine Teams dürfen Datenschutz und Recht derselben benannten Person zuweisen, nie standardmäßig der allgemeinen Admin-Rolle **[zu klären]**.
3. Betriebsrat erhält die Liste der Rolleninhaber halbjährlich und bei Änderung.
4. Jeder zweckgebundene Inhaltszugriff, jede Sperre, jede Aussonderung und jede Betroffenenentscheidung erzeugt ein Trail-Ereignis.
5. **Hinweis zum Umsetzungsstand:** Die getrennten Rollen `privacy` und `legal` sind zum Entwurfszeitpunkt nicht implementiert (Anlage 2).

## § 7 Protokollierung (Trail) und Zweckbindung

1. Pin führt einen Trail: ein angehängtes, durch Hash-Verkettung manipulationserkennendes Ereignisprotokoll (Anmeldung/Freigaben, Konfigurationsänderungen, Läufe, Freigaben, Befehle, Löschvermerke, Rollen- und Zugriffsvorgänge). Der Trail dient nur: (a) Nachweis kontrollierter GxP-Vorgänge, (b) Sicherheit und Aufklärung von Vorfällen, (c) Nachweis der Einhaltung dieser Vereinbarung und von Betroffenenrechten.
2. Trail-Daten dürfen nicht zur Leistungs- oder Verhaltenskontrolle verwendet werden (§ 3). Zugriff auf Trail-Ereignisse hat nur, wer ihn für diese Zwecke benötigt (Qualität, Datenschutz, Sicherheit **[Liste]**); der Zugriff ist protokolliert.
3. Trail-Ereignisse verwenden opake Nutzer-IDs; sie bleiben personenbezogen. Beim Ausscheiden wird der Verzeichniseintrag gelöscht, sodass die ID nicht mehr zuordenbar ist, soweit nicht eine Aufbewahrungspflicht entgegensteht **[zu klären]**.
4. Kontrollierte Ereignisse behalten ihren Inhalt für die Dauer des GxP-Plans (Art. 17 Abs. 3 lit. b, e DSGVO). Ereignisse zu gewöhnlichen Chats enthalten im Zielzustand keinen Klartextinhalt.
5. **Hinweis:** In der aktuellen Implementierung können Inhalte in Ereignis-Nutzlasten stehen; die Umstellung auf verschlüsselte Nutzlast-Blobs ist geplant (Phase 2 des Konzepts). Bis dahin dürfen im Pilotbetrieb nur synthetische oder unkritische Inhalte verwendet werden **[Pilotregel prüfen]**.

## § 8 Automatisierte Agenten und Zeitpläne

1. Agenten sind freigegebene Voreinstellungen (Anweisungen, Modell, Werkzeuge, Gedächtnis). Wer vorschlägt, darf nicht freigeben.
2. Ein Zeitplan läuft unter einer **widerruflichen Delegation** der Eigentümerin oder des Eigentümers. Die Delegation gilt höchstens **[90]** Tage (Arbeitsbereichsmaximum, Obergrenze 365 Tage); Eigentümer dürfen kürzen, nicht verlängern. Verlängerung erfordert erneute Freigabe durch eine von Eigentümer verschiedene Person.
3. Zeitpläne erzeugen **nur Entwürfe und Vorschläge**. Sie führen keine Aktion ohne menschliche Freigabe aus, auch nicht im kontrollierten Profil. Sie sind auf die freigegebene Agentenversion festgelegt.
4. Verlässt die Eigentümerin oder der Eigentümer das Unternehmen, pausiert der Zeitplan; ein neuer Eigentümer muss neu vorschlagen. Der Admin kann nicht still umhängen. Verpasste Läufe werden standardmäßig übersprungen und im Trail vermerkt; kein Nachholen.
5. Zeitpläne bewerten keine Beschäftigten und erzeugen keine Berichte über einzelne Personen.
6. **Benachrichtigungen:** In der App, per signiertem Webhook und optional per E-Mail über einen vom Admin konfigurierten Anbieter. E-Mails enthalten nur Titel und Links, **keine Inhalte** (keine Modellausgabe, keine Quelleninhalte). Teilnahme ist freiwillig (Opt-in).
7. **Umsetzungsstand:** Persistente Zeitpläne, Delegation und E-Mail-Benachrichtigung sind zum Entwurfszeitpunkt nicht implementiert; die Entwurfslogik für freigegebene Agenten (Vorschlag, Zweitfreigabe) ist implementiert.

## § 9 Externe Modelle und Datenabfluss

1. Pin nutzt nur vom Admin im Registry freigegebene Modellrouten (kein stilles Ausweichen auf ein anderes Modell). Zwei Arten:
   - **Private Route:** Inferenz auf unternehmenseigener bzw. von **[Hosting-Anbieter]** betriebener Infrastruktur; kein Dritt-Modellanbieter erhält Inhalte.
   - **Gehostete Route:** Eingaben, ausgewählte Dateien und Werkzeugergebnisse werden an **[Modellanbieter]** übermittelt. Voraussetzung: Auftragsverarbeitungsvertrag nach Art. 28 DSGVO, Drittlandprüfung (Kapitel V DSGVO) und Freigabe durch **[DSB]**.
2. Die Oberfläche zeigt vor dem Senden an, ob die Route privat oder gehostet ist.
3. **Lokales Screening (Zielzustand).** Vor einer gehosteten Route prüft ein lokaler Scanner (ohne Netzzugang) Eingaben auf personenbezogene Daten und vertrauliche Begriffe. Der Server setzt die Richtlinie durch: *warnen*, *maskieren* oder *blockieren*. Voreinstellung: warnen (gewöhnlich), maskieren (kontrolliert); der Admin kann auf blockieren verschärfen, Nutzende können „blockieren" nicht übergehen. Der Client warnt zusätzlich vor dem Senden. Maskierung ist Risikominderung, **keine Anonymisierung**; die Erkennung ist nicht garantiert vollständig. Protokolliert werden nur Scanner-Version, Anzahl und Aktion, nie Rohwerte.
4. Die Vertraulichkeitsbegriffe **[Liste/Verfahren]** werden vom Admin gepflegt; die Liste wird dem Betriebsrat vorgelegt. Das Screening dient dem Schutz vor Abfluss, nicht der Bewertung von Beschäftigten (§ 3).
5. Die Anbieter-Speicherfrist und etwaiger Trainingsausschluss sind im Vertrag zu regeln und dem Betriebsrat mitzuteilen **[Angaben]**.
6. **Umsetzungsstand:** Das lokale Screening ist zum Entwurfszeitpunkt nicht implementiert.

## § 10 Budgets

1. Budgets gelten je Arbeitsbereich, Team und Einzelperson und dienen der Kostenkontrolle und dem Schutz vor unbeabsichtigter Mehrnutzung.
2. Budgets, Verbrauchsdaten und Kosten werden **nicht zur Leistungs- oder Verhaltensbeurteilung** verwendet und nicht als Namensliste dargestellt. Verbrauchsberichte werden aggregiert (Cohort-Schwelle nach § 3 Abs. 2b); die Einzelsicht sehen nur die Person selbst und Admins in dem Umfang, der zur Fehlerbehebung (z. B. unklare Abbuchung) erforderlich ist **[Umfang zu klären]**.
3. Eine Budgetüberschreitung führt zur Ablehnung weiterer kostenpflichtiger Anfragen, nicht zu einer personenbezogenen Meldung an Vorgesetzte.

## § 11 Rechte der Beschäftigten

1. Beschäftigte haben die Rechte aus Art. 15 bis 22 DSGVO (Auskunft, Berichtigung, Löschung, Einschränkung, Übertragbarkeit, Widerspruch) sowie §§ 82, 83 BetrVG.
2. **Selbstbedienung:** Eigene gewöhnliche Chats einsehen, exportieren („Meine Daten herunterladen"), kürzer aufbewahren, löschen. Kontrollierte Datensätze werden nur nach Anzahl angezeigt.
3. **Betroffenenanfragen** gehen an **[Datenschutzrolle / DSB]**. Löschung kontrollierter oder gesperrter Daten kann nach Art. 17 Abs. 3 DSGVO abgelehnt werden; Pin markiert diese als „eingeschränkt" (keine weitere Verarbeitung, nicht in Suche und Modellkontext) und die Ablehnung wird mit Grund dokumentiert. Antwort innerhalb eines Monats (Art. 12 Abs. 3 DSGVO).
4. Transparenz: Die App weist verständlich darauf hin, dass Eingaben protokolliert werden, welche Route aktiv ist (privat/gehostet), welche Dateien übertragen werden und welche Aufbewahrung gilt. Information nach Art. 13 DSGVO: **[Verweis]**.
5. Beschäftigte können sich ohne Nachteile an Betriebsrat und DSB wenden (§ 84 BetrVG, Art. 38 Abs. 4 DSGVO).
6. Pin gibt Modellausgaben nicht als geprüfte Wahrheit aus; Beschäftigte bleiben für die Prüfung ihrer Arbeitsergebnisse zuständig. Entscheidungen mit rechtlicher Wirkung gegenüber Beschäftigten werden nicht automatisiert getroffen (Art. 22 DSGVO).
7. Schulung: Die Arbeitgeberin schult Nutzende zu Funktion, Grenzen, Datenschutz und KI-Kompetenz (Art. 4 KI-Verordnung) **[Schulungsplan]**.

## § 12 Änderungen und Evaluation

1. Änderungen, die Überwachungseignung, Datenkategorien, Fristen, Rollen, externe Routen oder Screening betreffen, bedürfen der vorherigen Zustimmung des Betriebsrats. Der Betriebsrat erhält neue Pin-Versionen mit Änderungsübersicht und das aktuelle Anlage-2-Verzeichnis **[Frist]**.
2. Eine Evaluation findet nach **[6 Monaten]** Pilot und danach jährlich statt (Teilnehmer: Arbeitgeberin, Betriebsrat, DSB, IT, Qualität). Gegenstand: Einhaltung der §§ 3 bis 10, Vorfälle, Beschwerden, Umsetzungsstand, DSFA-Aktualisierung.
3. Bei Verdacht auf Verstoß setzt der Betriebsrat die Arbeitgeberin in Kenntnis; die Arbeitgeberin stellt die betreffende Funktion bis zur Klärung ab **[Verfahren]**.
4. Einigungsstelle nach § 76 BetrVG bei Nichteinigung.

## § 13 Schlussbestimmungen

1. Inkrafttreten am **[Datum]**. Laufzeit **[unbefristet / befristet bis ...]**; Kündigung mit **[3 Monaten]** zum **[Quartalsende]**; Nachwirkung nach § 77 Abs. 6 BetrVG **[zu klären]**.
2. Anlagen: (1) Beschreibung des Systems und der Datenflüsse (DSFA, `dpia-draft.md`); (2) TOM-Übersicht mit Umsetzungsstand (`toms.md`); (3) Rolleninhaber; (4) Liste der Modellrouten und Anbieter; (5) Aufbewahrungsplan kontrollierter Datensätze der Qualität; (6) Liste der Vertraulichkeitsbegriffe.
3. Salvatorische Klausel **[Rechtsberatung]**. Schriftform **[ggf. elektronisch]**.
4. Diese Vereinbarung ersetzt nicht die Pflicht der Arbeitgeberin zu Verzeichnis (Art. 30), DSFA (Art. 35) und Auftragsverarbeitungsverträgen (Art. 28 DSGVO).

[Ort], [Datum]

[Unternehmen] (Arbeitgeberin) ................ [Betriebsrat] (Vorsitzende/r) ................

## Offene Punkte für Rechtsberatung und Betriebsrat

- Art. 88 DSGVO / § 26 Abs. 4 BDSG / EuGH C-34/21 (siehe Hinweis oben).
- Zuständigkeit Betriebsrat, Gesamt- oder Konzernbetriebsrat.
- Verwertungsverbot (§ 3 Abs. 1) und Folgen bei Verstoß.
- Pflichtnutzung vs. Freiwilligkeit; Pilotregeln für echte Daten vor Umsetzung der Verschlüsselung.
- Cohort-Schwelle, Aufbewahrungsgrenzen, Einzelsicht auf Budgetdaten.
