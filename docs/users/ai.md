# Using the RingCentral AI Assistant

!!! warning "App Connect's AI Assistant is currently in BETA"

In App Connect, RingCentral's [AI Assistant](https://www.ringcentral.com/ringex/ai-assistant.html) helps save you time by taking critical call notes for you, so that you can place a greater focus on the person you are speaking with. 

## Availability

AI Assistant is always on when your RingCentral account supports AI features. There is nothing to turn on.

## Auto-starting AI Assistant

Under **Settings → Phone**, users can toggle "Auto-start AI Assistant" to automatically generate smart notes and a transcript for every call.

## Live transcription

During a call, AI Assistant shows you a live transcript of your call.

<figure markdown>
  ![Quick Access badge](../img/transcription-ai-live-transcript.png)
  <figcaption>RingCentral's AI Assistant in App Connect providing a live transcription of a call</figcaption>
</figure>

## AI generated summaries and notes

When your phone call is complete, AI Assistant processes the call and generates the following for you to use in follow-up activities:

* Transcript
* Call summary (AI notes)

AI Assistant's summary may also include highlights such as key take-aways, tasks and action items, and decisions made. For richer artifacts such as bulleted summaries, sentiment, and AI scores across every call, see [AI Conversation Expert (ACE) logging](ace.md) and [What does App Connect cost?](../troubleshooting/app-connect-cost.md#which-one-is-right-for-you).

<figure markdown>
  ![Quick Access badge](../img/transcription-ai-notes.png)
  <figcaption>RingCentral's AI Assistant can generate key artifacts automatically for you when a call ends</figcaption>
</figure>

## Logging AI artifacts in your CRM

--8<-- "docs/_snippets/ai-artifacts-free-period.md"

See [What does App Connect cost?](../troubleshooting/app-connect-cost.md) for the full picture.

App Connect can log the AI Assistant's **AI notes/summary** and **transcript** in your CRM, so your system of record has a complete record of the phone call.

* The call log is created first. The AI notes and transcript are added to the same record when they become available after the call ends, so there can be a short delay. See the [call logging sequence](logging.md#call-logging-sequence).
* Under **Settings → Call log details**, you can choose whether to include **AI notes/summary** and **Transcript**. Both are included by default. See [Controlling what information gets logged](logging.md#controlling-what-information-gets-logged).
* Not every CRM connector logs these artifacts in the same way, and some CRMs limit the length of a transcript. For example, NetSuite truncates transcripts over 4,000 words.
