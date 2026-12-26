# Content guidelines

For every site Michael publishes: 4thcltr.com, heuristics.4thcltr.com, papers.4thcltr.com and gorfed.net; the product sites BinderCurve, MoonMan, Promptboi, Denseware and ssatcy.com; the music and label sites gorfmusic.com, subrythm.com, blackpixelrecords.com, anal0g.org and ACID2REAPER; and the repositories behind them. Every word a visitor reads follows this, whoever or whatever wrote it. Rule 11 gives each kind of operational and legal text a home: a contract, a confirmation email, the terms page or the privacy policy. A client obligation also gets one line per obligation where the client decides. All of this text follows the voice rules too. The guideline is distributed with the verification kit; change it upstream in gorfednet/.github, then refresh the kit in each repository. The voice lint (`check-voice`) enforces the parts a machine can check and fails the build when they slip.

The aim, decided 30 October 2026: the sites sound like the person or the product behind them, not like a model. The practice is one person, so his sites say "I". Contractions are used where speech would use them.

The baseline was reset on 6 November 2026 (owner: "more concise, more human, more bullets less long form sentences"). The October version copied Michael's writing from before 2023, with its long clause-piling sentences and trailing asides. That style is retired. Short sentences, few commas and bullets are the house voice now, on LinkedIn and on every site below. A sentence he typed for a social post is the one exception (see In his own voice).

The register was tightened on 17 November 2026, after the owner said that plain "I did" openers and too many commas read as young. The 6 November baseline stays. The Register section has the two changes. Fewer sentences open with "I". A comma no longer joins two sentences.

## Who we are writing for

A product team that owns the page we are describing, a founder deciding whether to hire us, a customer of one of the products, or a peer reading the record. They know the words. Explain nothing they already know, and never explain the obvious to sound thorough.

## Who speaks

| Site | Speaker | How |
|------|---------|-----|
| 4thcltr.com, heuristics.4thcltr.com, papers.4thcltr.com, gorfed.net | Michael, as "I" | "We" only for work done with a named partner or co-founder. "4th Culture" is the subject of at most one sentence per page, where the page has to name the business. Never "Michael" in the third person on his own pages. |
| BinderCurve, MoonMan, Promptboi, Denseware, ssatcy.com | The product | The product by its name ("BinderCurve shows…"), or "we" for the people behind it. Never "I", never Michael in the third person outside a signed credit (below). Describe behaviour from the user's side: "Tapping Continue will take you to…" |
| gorfmusic.com, subrythm.com, blackpixelrecords.com, anal0g.org, ACID2REAPER | The artist or the label | An artist page speaks as the artist ("I" when the artist is one person). A label page speaks as the label, by name or as "we". |
| rowanmcarthur.com | Rowan | Rowan's own voice. Out of scope until Rowan agrees to a guideline. |

A signed credit on an About page may name the maker in the third person ("MoonMan is made by Michael Duncan McArthur"). It's the one exception to the product row above. MoonMan and BinderCurve both have one, and MoonMan's was kept on 30 October 2026 after a "we" version of the bio made false claims.

On heuristics.4thcltr.com the method and limits lines say "I", because Michael built the method and signs the reviewed tiers. One "I" opener in a paragraph is enough. The analysis, the browser and the page are the subjects of the other sentences (see Register). A finding keeps the page element as its subject ("The Sort control hides three of the seven options at 390 px"), because the finding is about the page, not about the reviewer.

### In his own voice (decided 25 December 2026)

The owner said "My own voice please", then "Always". Anything published as Michael is in his voice from the first draft: his sites, case studies, posts and bios.

- **Proper grammar.** The owner said 'Never say "me and" use proper grammar'. Commas follow Register. An opening clause with its own verb takes one ("When something breaks, I want the cause"). A short opening phrase takes none. Two full clauses become two sentences, never one run together without a comma. A sentence he typed for a LinkedIn or social post stays whole: add the comma it needs.
- **LinkedIn and social posts** are built from the sentences he typed, in his order, with spelling and grammar fixed. His phrases stay, worn ones included. No explaining line is added. Any line that isn't his is marked in the draft he reads. The text to post has no marks.
- **His sentence wins in a LinkedIn or social post** over every voice rule here, whether `check-voice` or the editor would flag it. His phrases and rhythm stay. Only spelling and grammar are fixed. Facts and the rules on naming clients and products still hold.
- **A case study** takes his manner, never his verbatim lines. The manner comes from his typed answers and the approved 4thcltr.com and gorfed.net copy. He reads a new or rewritten one in chat before it ships.

## Voice

1. **Say the thing first.** Open with the fault, the offer, the fact. Never open with praise and pivot ("Polished and consistent. The work left is in the corners."). If a reader needs to know what works, it is one plain sentence at the end.
2. **No aphorisms.** A sentence that would survive on its own as a quotation is rewritten as a statement with a subject and a measurement. "A level is not a score" becomes "There is no overall rating."
3. **No antithesis for effect.** "The counts are measured and the levels are judged" is rhythm, not information. Say what each comes from. "X, not Y" and "not X but Y" count (see Sound like a person).
4. **No metaphors for software.** No doors, corners, seams, surfaces, journeys, friction that sits, experiences that feel. A page is a page; a button is a button. Nothing is "stray", and nothing is "in good order".
5. **Name the thing.** The control, the page, the pixel count, the price, the date. Quote the site's own label. "The Sort control" beats "sorting".
6. **Plain verbs.** Shows, opens, covers, hides, fails, reads, measures, costs. Not: sits, lives, slips, carries (for UI), lets down, holds up, lets (anyone) down, the work left, unlocks, empowers, elevates, leverages, delivers (for anything but a parcel).
7. **One list in a paragraph, and no triads for rhythm.** Three items because there are three, never because three sounds finished.
8. **No hedges and no intensifiers.** Not "quite", "truly", "simply", "seamless", "robust", "cutting-edge", "ensure", "powerful", "delightful", "intuitive", "best-in-class", "world-class". If a claim needs a number, give the number; if there is no number, drop the claim.
9. **No filler openers.** Not "In today's", "It's worth noting", "Importantly", "Ultimately", "At the end of the day", "Whether you're", "in order to", "the fact that".
10. **Tics are rationed.** "Without saying so", "as if", "whatever the", "nothing is drawn", "the rest": at most once per page, never in a summary or a heading.
11. **No internal notes or process detail (owner, 6 November 2026, widened 21 November 2026, split 7 December 2026).** Visitor copy says only what a visitor needs to choose and act. That's what shipped, who it's for, what it does and what to do next. These three kinds of internal note stay off the page. A client obligation isn't one of them. The last bullet says where it goes.
    - Process detail is how the engineering checks work. It covers gates, CI, test floors, merge or deploy rules, runner pools and review bots. "I own the product and the design system" stays. "Changes pass gates I wrote before they merge" goes. A page whose job is to explain the method is exempt. Examples are the assessment method and limits, a paper or a README.
    - Internal operations are scheduling rules and buffers, vendor rules and setup, and how a booking tool is configured. None of it goes on a visitor page such as a home, booking, product or about page, or in form copy. Its homes are a contract, a confirmation email and a README. Send it to the person who needs it, when they need it.
    - Privacy notes go in the site's privacy policy, as a rule decided on 21 November 2026. That covers any note about data handling, processors, cookies, recording or retention. Unless the law requires it where data is collected, none of it goes in page or form copy. The privacy policy is its home. Next to a button or form goes at most a plain link to the privacy policy. Add any notice the law requires, such as a recording or consent line. Legal terms go on the terms page.
    - Client obligations are what the client agrees to pay or do. Examples are a deposit, cancellation terms, a travel fee or a travel hold. They aren't internal notes. A rule the client must follow is a client obligation. How the calendar and vendors are run stays internal. Where the client decides, before they commit, each obligation gets one plain line. That's usually the booking page. The full text goes on the terms page, and the lines link to it. A paragraph of policy goes nowhere on the page, above, beside or below the button. The owner split it out of internal operations on 7 December 2026 with "Yes, split it".

    Test. If the visitor would act no differently without the sentence, it's a note to ourselves. Cut it or move it.

    Both examples come from the gorfmusic.com booking page on 21 November 2026. The owner's words that day were "pay attention to whats internal notes vs client facing messaging".
    - A paragraph on a deposit and a travel hold sat above the booking button. It's a client obligation. Under the 7 December rule it becomes a one-line summary beside the button. The summary links to the terms page.
    - Beside the button, another paragraph explained how Calendly sets cookies and runs a notetaker. It's a privacy note, so it moved to the privacy policy at /privacy/. The one line saying the call is recorded, if the law requires it there, stays beside the button.
12. **No vendor or model name in an interface (owner, 24 December 2026).** His words were "Don't name Claude unless in privacy policy like our other fleet sites". Buttons, headings, answers, errors, help, page titles, accessible names, share text and store text never name an AI vendor or model. They say "Ask" or "AI". Only privacy text and the AI Use tag may name one.

    Content isn't interface, so this rule doesn't reach it. Content is a paper, analysis, case study or CV that's about the tools. An analysis of someone else's site isn't about the tools. Its method line says "AI".
13. **Expect to be believed (owner, 25 December 2026).** State the facts, then stop.
    - Never vouch for the work, invite doubt about it or apologize for it.
    - Don't answer a doubt nobody raised.
    - Don't point at outside proof in a sentence that only needs the fact.
    - Don't apologize for a small team or for how the work was done.
    - Don't boast instead. Never go past the facts.
    - Credits, source links, legal terms and stated limits stay. So do numbers and third-party results such as awards, rankings, press and a sale price. Method and limits lines stay, in an FAQ too. So do the AI use statement and the AI Use tag.
    - A sentence he typed for a LinkedIn or social post keeps his words. Its spelling and grammar mistakes are fixed (see In his own voice).

    4thcltr.com, 25 December 2026. Before: "Here are {count} projects that shipped and found an audience, each one documented by someone other than me." After: "Here are {count} projects that shipped and found an audience."

## Sound like a person

Model-written copy has a shape a reader recognizes before they can say why. These are the tells, with the fix after each. The lint catches five of them in part (see Enforcement). The editor catches the others.

| Tell | Example from the sites, 30 October 2026 | Fix |
|------|------|-----|
| Clause-piling | "I directed product design on KINETiQ, Klick's omnichannel life sciences brand management platform for marketing automation and rapid commercialization." | Split it, or make it bullets. One comma per sentence (see the habits below). |
| "X, not Y" and "not X but Y" | "I stay in the build itself, not only the direction of it." | Say what is true. "I set the direction and still build." At most one antithesis per page, "X over Y" and "instead of" included. |
| Lists of three for rhythm | "taste, memory and argument"; "cultural range, human judgment and automation". | Count the things. List three only when there are three. At most one triad per paragraph. |
| Colon-led statements | "The commitment: use the tools without handing them the decisions." | Write the sentence. "I use the tools and make the decisions myself." A colon introduces a list or a label, never a punchline. |
| Abstract nouns for concrete things | "Differentiation begins before the interface."; judgment, intent, posture, craft, clarity, "the space between". | Name the client, the page, the month, the number. A sentence's subject is a person or a thing. |
| Summaries that restate | A paragraph that explains the template problem, then ends "Deciding what deserves to exist is still a person's job." | End on a fact or on what happens next. Cut the closing line. |
| No speaker | "A person sets the intent, judges the work and accepts the consequences." | Put the speaker in, once. "I set the direction, judge the work and accept the consequences." One "I" opener is enough for a paragraph (see Register). |
| Anaphora | "The same rounded card. The same gradient hero. The same three-column feature grid." | One sentence with one list. Never start two sentences in a row with the same words. Register has the rule for "I". |
| Headings as sentences | "Work over posture." "The principal stays in the work." | A noun phrase with no full stop: "What I've shipped". |

The tell is density, not the device. One "X, not Y" on a page is a sentence; one in every paragraph is a model.

### Habits to use

The October baseline measured 373 sentences Michael wrote before 2023 (median 20 words, 21% over 30) and told writers to match them. On 6 November 2026 he said that read as long-winded and AI-like. These replace it.

- **Short sentences.** Median 10 to 14 words in prose. None over 22. A run of three sentences of the same length is a sign to cut one down or join two.
- **One comma per sentence**, not counting the commas inside a list. No semicolons, no ellipses, no em dashes. When a sentence needs a second comma, make it two sentences, or a colon and a list (see Register).
- **Bullets over paragraphs.** Where a section lists achievements, features or facts, write a one-line opener and then bullets. Each bullet is one fact. It starts with a verb or a name and has no full stop unless it holds two sentences.
- **Outcome first.** Say what happened, then how. "GIC trading went digital" before the order ticket that made it possible.
- **Leader, then maker.** On his own pages and profiles, show the people he led or the partners he lined up, then the hands-on part. He's an executive who still designs and codes.
- **Tell what happened, in order.** Name the client, the deliverable, the month and year, the duration and the count: "nine months at the agency", "upwards of 50 clients".
- **Plain, concrete words.** Made, built, designed, launched, led, directed, ran, worked with, brought on, co-founded. "Bandaid" and "duct tape" are allowed when they are the right word.
- **No trailing asides.** No "or what have you", "and so on", "amongst other things", and no parenthetical jokes. Parentheses hold dates, qualifiers and abbreviations only.
- **Contractions.** I'm, I've, I'll, it's, don't, didn't, can't, where speech would use them. "I am Michael" is a form; "I'm Michael" is a person.
- **The user's side for behaviour.** On product pages and in the assessment: "Tapping the profile picture will take you to the Edit Profile screen." "If the page can't be reached, I'll email you what to allow."
- **Say when something is bad, with the number.** "Four of the five home pages I measured use the same template. It's a costly bandaid." (An illustration, not a site fact.)
- **Credit others by role.** "We" for work with a co-founder or a named partner; "I" for his own part.
- **One position per page.** "I believe" at most once per page, followed by the reason.

### Register

Added 17 November 2026. The copy was short and plain but it still read young. There were two causes. Sentence after sentence opened with "I did", "I built" or "I've made". Commas joined two sentences where a full stop belonged. The speaker is still "I". These rules say where it goes.

- **"I" is for what he decided or answers for.** Use it where he decides, judges, promises, gives an opinion, names his role or states a limit of his own work. A result takes the work as its subject: the product, the client, the page or the number.
- **Open with the thing.** At most one sentence in four on a page opens with "I", "I've", "I'm", "I'll" or "I'd". At most one in a paragraph. Never three in a row, whether they're sentences, paragraphs, bullets or cards.
- **Move "I" back.** Open with the time, the place, the client or the result. "At Klick I directed product design on KINETiQ." "For 27 years I've designed digital products." A short opening phrase takes no comma.
- **One "I" per sentence.** Don't repeat it after "and", "but" or "so". "I read every brief and reply myself."
- **Name the role.** No "I did", "I worked on", "I helped with" or "I was involved in". Name the role, or use a verb that says what he was accountable for. "I was the UX lead" becomes "UX lead" in an entry.
- **Entries under a heading drop "I".** A role entry, an achievement bullet or a card already has a heading that names its subject. A paragraph of prose keeps its subject. Start it with the verb or the role: "Directed product design on KINETiQ."
- **A comma marks one pause.** It never joins two sentences. Where "and", "but" or "so" follows a comma between two full sentences, use a full stop. Or drop the comma and the repeated subject.
- **A colon before conditions.** A second comma often opens a list of conditions. Use a colon there. "This analysis covers public pages only: signed out, on the date shown, at the sizes listed."

One "I built" on a page is a claim he can make. The fault is a run of them.

### Where a habit loses to the guideline

A sentence he typed for a LinkedIn or social post is exempt (see In his own voice).

- **Numbers from 10 up.** He writes "fifty clients". The guideline wins: "50 clients". His "nine months" stands.
- **Dates.** He writes "February 7th". The guideline wins: "7 February", with the year after it.
- **"In order to" and "as well as".** "To" and "and" do the job.
- **Exclamation marks and "very".** None on the sites.
- **Resume puffery.** Not "vast", "incredible", "extremely capable", "great asset", "disrupt".

## Structure

- A summary is three or four flat sentences: the two or three biggest facts with their numbers, then any condition the reader must know (vantage, date, what was not examined).
- Headings are nouns or noun phrases, under eight words, no colons, no full stop, no questions unless the page is a FAQ.
- Button and link labels are verb first and name the destination or result: "Download the PDF", "Order an analysis", not "Learn more", "Get started", "Read more", "Click here".
- The link to the AI Use Levels spec reads "Read more about AI Use Levels" on every site, linked as a whole. It names its destination, so the ban on a bare "Read more" doesn't apply.
- Error and empty states say what happened, what it means and what to do, in that order, in one or two sentences.
- A footer links to another site only when its own site owns the subject. On 28 November 2026 the owner put it as "you put links on a record label for bands not on it". A label doesn't link bands that aren't on it. A band site doesn't link the label or other acts. The link to AI Use Levels is the one exception.
- On sites, the AI use item always carries the AI use icon and reads "[icon] AI Use", with Use capitalized. It reads "[icon] AI USE" only where the footer sets its text in all caps. On 29 November 2026 the owner put it as "If not all caps, lets use "[icon] AI Use" with Use capitalized on sites as a rule", then "there should always be an AI use icon".
- A site's standing statement about AI use appears only inside its AI use overlay or panel. It never appears in the footer or the page body. On a music site it says no AI is used to write, produce, process, mix or master the music. A bio, FAQ or article that mentions AI in passing is not the standing statement, and this rule leaves it alone. On 28 November 2026 the owner put it as "the AI statement should always live within the overlay behind the interaction on all our sites - it's too prominent to show overtly in the footer". Placement is a standard on every site: the statement is the first thing in the overlay body, under the header, above the tag and above the divider line. A site that makes or publishes music, ssatcy.com and denseware.com included, opens with the no-AI music line. On 29 November 2026 the owner put it as "I prefer this note going at the top of this module, before the tag, under the header before the line break as a standard".
- Captions say what the picture shows and when it was taken. Never "as seen here".
- [Design tells](https://github.com/gorfednet/.github/blob/main/docs/design-tells.md) lists the layout marks that make a page look generated. promptboi.com is the exception: its look and its own marketing lines are meant to seem generated, though its privacy text, form labels and errors stay plain and `check-voice` still applies.

## Numbers, names and spelling

- Counts follow Canadian Press (owner, 14 and 20 November 2026).
    - Spell out one to nine when counting in prose: "two sentences", "nine months". Use digits from 10 up: "50 clients".
    - Always use digits for dates, times, money, percentages, scores, ratings, versions and ages. A measurement with a unit symbol takes digits too: "390 px". So does a number that names a step, page, rule or line: "step 2", "rule 11".
    - Tables of figures, data and code keep digits. A sentence in a table cell follows the prose rule.
    - A sentence never starts with a digit. Spell the number out or recast the sentence.
    - House exception: a pair that counts one thing takes digits when either number is 10 or more, as in "3 of the 12 pages". "One of the 12 best apps" keeps its "one".
- Units once per sentence, after the last number: "1440, 820 and 390 px".
- Currency with its code the first time on a page: "CA$129", then "$129".
- Dates as "25 October 2026"; times in Eastern with "ET".
- Company and product names exactly as they style them: "Costco.com", "WCAG 2.2", "axe", "KINETiQ".
- Canadian Press spelling: behaviour, centre, colour, cheque, honours, with -ize (organize, recognize, optimize). The lint does not check spelling; the editor does.

## Localization

4thcltr.com is read in 13 locales. English copy is written to translate: no idioms, no puns, no cultural shorthand, no sentence that only works with English word order. Contractions translate; a translator renders "I'm" in the register a person would use in that language. Keep strings under about 120 characters where the layout is tight (buttons, cards, nav). A translation that cannot be made as plain as the English is a note back to the author, not a looser translation.

## Accessibility of language

Reading level of a national newspaper, or easier. A median sentence of 10 to 14 words, none over 22. Acronyms expanded on first use except WCAG, UX, URL, PDF, API. Link text makes sense out of context. Nothing conveyed by colour, position or tone alone.

## Before and after

Lines 1 to 8 as they read on 30 October 2026, rewritten under the 6 November baseline and the 17 November register. Lines 9 to 11 as they read on 17 November 2026. Every fact and number is kept, except process detail that rule 11 removes. Placeholders stay as they are.

1. Tenet title and first sentence (4thcltr.com)
   - Before: "Work over posture. {years} years of shipped work includes two patent filings, Canada's top-ranked digital brokerage three years running and a health-transport product acquired for $57.5M."
   - After: "What I've shipped" as the heading, then bullets: "Two patent filings at TD" · "Canada's top-ranked digital brokerage (three years running)" · "A health-transport product, acquired for $57.5M".
2. Same tenet, the TowIt sentence
   - Before: "Some of it started from nothing: TowIt, co-founded and named one of the 12 best apps made in Canada, and Klick's KINETiQ platform."
   - After: "Some of it started from nothing. The TowIt app I co-founded was named one of the 12 best apps made in Canada. KINETiQ at Klick began as a blank page too."
3. Bio opening (`whoBio.leadItalic`)
   - Before: "I am Michael Duncan McArthur. For {years} years I have shaped complex, regulated and closely scrutinised products."
   - After: "I'm Michael Duncan McArthur. For {years} years I've shaped products that are complex, regulated and closely scrutinized."
4. Bio, first paragraph, first sentence
   - Before: "I stay in the build itself, not only the direction of it: today that means directing agents through the interface, the services behind it and the infrastructure they run on, with checks that prove the work before it ships."
   - After: "I set the direction and still build. These days I direct agents across the interface, the services and the infrastructure."
5. Section "who" lede
   - Before: "Michael leads every engagement directly, directs the agents that do much of the building, and brings in trusted partners only when the work calls for them."
   - After: "On every engagement I lead the work myself. Agents do much of the building under my direction. When the work needs them, I bring in trusted partners."
6. Home hero lede
   - Before: "Products that stand apart get chosen, and kept. {studio} finds what sets yours apart and takes it from strategy to shipped software."
   - After: "People choose products that stand apart. I'll find what sets yours apart and take it from strategy to shipped software."
7. Assessment FAQ, "Is it written by a person or a machine?"
   - Before: "The Automated tier is written by an assessment engine Michael built and tuned, from measurements of your pages and his own evaluation method. On the reviewed tiers he reads, edits and signs every finding."
   - After: "Both, depending on the tier. An engine I built writes the Automated tier from measurements of your pages. On the reviewed tiers I read, edit and sign every finding."
8. heuristics.4thcltr.com, `limits`
   - Before: "No real users were observed. Only public pages were examined, signed out, on the date shown, at the sizes listed. A browser took the measurements; the numbers are in each finding."
   - After: "This analysis covers public pages only: signed out, on the date shown, at the sizes listed. I didn't observe real users. A browser took the measurements. Each finding gives its numbers."
9. Home page card under the heading "Music" (gorfed.net)
   - Before: "I've produced as Gorf since 2003, with Denseware and SSATCY alongside. I've logged 47 performances since 2004."
   - After: "Producing as Gorf since 2003, with Denseware and SSATCY alongside. Logged 47 performances since 2004."
10. Role entry under its job title (gorfed.net)
    - Before: "I managed 3 direct reports in TD Invent's Human-Centered Design Practice. I was the most senior hands-on craft leader on a Wealth design team of about 22."
    - After: "Managed three direct reports in TD Invent's Human-Centered Design Practice. Most senior hands-on craft leader on a Wealth design team of about 22."
11. heuristics.4thcltr.com, method page
    - Before: "I publish each analysis for criticism and review, and I write it for the company's own digital product team."
    - After: "I publish each analysis for criticism and review. It's written for the company's own digital product team."

## Where the guideline applies

- Site copy, locale files, metadata, structured data, feeds and social cards.
- LinkedIn and social posts, case studies and bios published as Michael.
- Every published analysis: the summary, each finding's observation, implication and recommendation, the method line, captions.
- Drafts written by a model. The rules and the Who speaks row go in the brief; the lint catches what the brief missed; a person reads the result before it ships.
- Pull request bodies and release notes that become public.

### Published writing (decided 8 December 2026)

Papers, essays and analyses on his own-voice sites (4thcltr.com and its subdomains, gorfed.net) are written in this voice from the first draft. The 4thcltr.com and gorfed.net copy he approved is the model to match.

- **A voice fix is a full rewrite.** Every sentence is redrafted against this guideline. That includes the title, summary, description and social card text. A light edit of the old text doesn't count. A sentence is kept only when it already passes every habit.
- **The editor proves it.** The handback gives word count, median and longest sentence, and the share of sentences changed, before and after. It also gives the `check-voice` result.
- **He reads the whole draft before it ships.** The full text goes in the chat, never a link to the PR.

## Enforcement

`check-voice` runs in every repository's test suite over built pages, content files and JSX source. It fails on the phrase lists in rules 4, 6, 8, 9 and 10 (every phrase the lint bans is named in those rules), on the praise-then-pivot shape in summaries, on "Learn more"/"Click here"/"Get started"/"Read more" as link text, and on a summary over four sentences. Antithesis (rule 3) and a colon-led statement fail too. Long sentences (`rhythm`) and abstract nouns (`abstract`) only warn. A warning prints and never fails the run.

One more warning, `numbers`, reads body text and summaries. It fires on a lone digit from 1 to 9 before a counted noun such as "sentences", "years" or "clients". The string has to be four words or more. It skips money, units, dates, versions, ages and numbered things such as steps and pages. It also passes over Markdown table cells, ranges and pairs such as "3 of the 7 options". It reads only the nouns on its list, so the editor still checks the rest.

Register has five more warnings. They read body text and summaries, never headings or link text. An "I" opener is a sentence that starts with "I", "I've", "I'm", "I'll" or "I'd".

| Warning | Fires when |
|---------|------------|
| `i-run` | Three or more sentences in a row in one string are "I" openers. |
| `i-share` | A string has four or more sentences and at least half are "I" openers. It stays quiet where `i-run` fired. |
| `i-lead` | In an HTML, Markdown, `.jsx` or `.tsx` file, three or more body strings in a row start with an "I" opener. Headings, link text, summaries and strings under four words are passed over. |
| `i-join` | An "I" opener repeats "I" after ", and", ", but" or ", so". |
| `commas` | A sentence that ends in a full stop, "?" or "!" has two or more commas outside a list. |

For `commas`, an item of four words or fewer between two commas makes both of them list commas. A comma is a list comma too when one to four words and then "and" or "or" follow it. A series that closes with ", and" or ", or" is a list. It isn't one when a part after a comma starts with a clause word such as "because", "so", "which" or "with" (the lint has 17). Commas inside parentheses and inside numbers aren't counted.

An allowlist entry names the string, the reason and a review date. The allowlist can only shrink between releases. A finding the lint cannot see is still the editor's to catch. That covers most of Sound like a person, and rules 12 and 13 of Voice. It also covers four Register rules: roles, what "I" is for, the one-in-four share on a page and a second "I" with no comma before it.
