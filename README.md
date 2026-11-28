# Arbio guest service

A guest can report an apartment problem by voice or text, bring a person into the call and follow the work through to confirmation. The operator sees the conversation, relevant booking information and suggested next steps. After a human-led call, the operator reviews the plan before the assistant sends work to cleaning or maintenance.

## Run the prototype

With Node.js 24 or later, run the following from the repository root.

```sh
npm ci
npm run pilot
```

Open [the operator inbox](http://127.0.0.1:8801). The first run writes the local login code to `var/pilot/staff-passcode`. Select a reservation, open a case and use its guest link in a second browser to try both sides of the conversation.

Arbio’s sample provides the bookings and existing work schedule. The default ticket connector simulates a response from the responsible team with a 20-minute ETA. Set `PILOT_SIMULATED_DELAY_SECONDS=10` before starting for a short demo. In both cases the guest confirms the outcome. A configured external connector can send approved work to an existing system.

The operator’s **Einsatzplanung** page shows team and individual workload, comparable repairs, ETA changes, human/agent handoffs and imported meeting actions. From a dispatched job, share a private technician link to record a narrated repair and confirm the structured report. To explore a separate local demo with six completed jobs and an active building incident, run `npm run demo:workload` and open [the workload demo](http://127.0.0.1:8802/workload) with the demo password `arbio-workload-demo`.

Run `npm run test:pilot` to check the guest, operator and ticket flows. The operating guide covers speech setup, credentials, HTTPS, evidence and the ticket connector contract. [Operating guide](docs/PILOT.md) · [Repository handoff](SCOPE.md)
