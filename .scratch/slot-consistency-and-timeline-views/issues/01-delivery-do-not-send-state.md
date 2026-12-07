Type: task
Status: resolved

# 01: Delivery `do_not_send` state and CLI command

Spec: [../spec.md](../spec.md#1-delivery-do_not_send-state-ticket-01)

## Scope

1. **Schema** (`src/schemas/delivery.ts`):
   - Add optional `DeliveryDoNotSendSchema = z.object({ marked_at: z.string().datetime({ offset: true }), reason: z.string().min(1) }).strict()`.
   - Add optional `do_not_send: DeliveryDoNotSendSchema.optional()` to `DeliveryYamlSchema`.
   - Add result schema `CancelDeliveryResultSchema` for structured CLI `--json` output.

2. **Core** (`src/core/delivery.ts`):
   - Add `cancelDelivery({ deliveryFolder, reason, projectOption, cwd, config })`:
     - Acquires `.delivery.lock` and reads `delivery.yaml`.
     - Rejects (`EXIT_PRECONDITION`) if `dispatches.length > 0` ("Cannot mark an already-dispatched Delivery as do-not-send").
     - Rejects (`EXIT_PRECONDITION`) if `do_not_send` is already set.
     - Writes `do_not_send: { marked_at, reason }` atomically to `delivery.yaml`.
   - Update `recordDispatch` and `packDelivery` to reject (`EXIT_PRECONDITION`) if `delivery.do_not_send` is set.
   - No undo/uncancel command.

3. **CLI** (`src/cli/wpkg.ts`):
   - Add `wpkg project deliver cancel <folder> --reason <text> [--project <name>] [--json]`.
   - Update `SKILL.md` / `references/project-delivery.md` help text if appropriate.

4. **Tests**:
   - Add tests covering: marking an unsent Delivery, rejecting an already-dispatched Delivery, rejecting subsequent `dispatch` and `pack`, backward compatibility with existing `delivery.yaml` files without `do_not_send`.

## Acceptance Criteria

- Existing `delivery.yaml` files without `do_not_send` parse cleanly.
- `wpkg project deliver cancel` enforces `dispatches.length === 0` under `.delivery.lock`.
- `wpkg project dispatch` and `wpkg project deliver pack` refuse cancelled Deliveries.
- All unit and integration tests pass.
