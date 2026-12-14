import { query } from "./db";
import { type ConsoleChatGoalBudget, type BudgetRow, budgetFromRow, required } from "./console-chat-goal-shared";

export async function getCurrentConsoleChatGoalBudget(orgId: string, goalId: string): Promise<ConsoleChatGoalBudget | null> {
  const rows = await query<BudgetRow>(
    `SELECT budget.* FROM console_chat_goals AS goal
      JOIN console_chat_goal_budget_windows AS budget
        ON budget.org_id = goal.org_id AND budget.goal_id = goal.goal_id AND budget.budget_epoch = goal.current_budget_epoch
      WHERE goal.org_id = $1 AND goal.goal_id = $2`,
    [required(orgId, "orgId"), required(goalId, "goalId")]
  );
  return rows[0] ? budgetFromRow(rows[0]) : null;
}
