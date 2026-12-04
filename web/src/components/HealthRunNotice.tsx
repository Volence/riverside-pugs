/**
 * The one line players see when their match is scored with health-run
 * scoring (src/healthRunMode.ts plannedScoringRule, or for a pop
 * src/healthRunPicks.ts lobbyRule): on the Play page during the ready check,
 * the campaign vote and while the match forms and plays, on the match page while it is in progress and on
 * its Live card. The Discord match card says the same (src/discord/presenter.ts
 * HEALTH_RUN_CARD_LINE). Plain words and a link to the explainer.
 */
export function HealthRunNotice() {
  return (
    <p class="muted" data-testid="health-run-notice">
      This match uses <strong>health-run scoring</strong>: points for walking, the tank and the saferoom, paid by
      health. <a href="/scoring">How it works</a>
    </p>
  );
}
