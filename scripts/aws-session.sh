#!/usr/bin/env bash
# Start or pause the parts of the RoomFit AWS setup that cost money while idle.
#   npm run aws:up    start the database, create the Secrets Manager endpoint (about 5 minutes until ready)
#                     and turn the jobWorker's SQS trigger back on if the lab switched it off
#   npm run aws:down  delete the Secrets Manager endpoint and stop the database
# Everything else (Lambdas, API Gateway, S3, Cognito, queues) costs nothing while unused and stays as it is.
# Needs fresh Learner Lab keys in ~/.aws/credentials. Safe to run twice.
set -euo pipefail
export AWS_REGION=us-east-1 AWS_PAGER=""

DB=roomfit
ENDPOINT_NAME=roomfit-secretsmanager
ENDPOINT_SG=roomfit-endpoint-sg
SERVICE=com.amazonaws.us-east-1.secretsmanager
JOB_WORKER=roomfit-prod-jobWorker

param() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text; }
db_status() { aws rds describe-db-instances --db-instance-identifier "$DB" --query 'DBInstances[0].DBInstanceStatus' --output text; }
# Secrets Manager endpoints of this project, by service and the project tag (not the Name tag: one made by hand
# during setup has no Name, and missing it here means aws:up tries to create a second one and aws:down never
# deletes it). `endpoint_ids` lists all of them, `endpoint_id` the first or "None".
endpoint_ids() {
  aws ec2 describe-vpc-endpoints \
    --filters "Name=service-name,Values=$SERVICE" "Name=tag:project,Values=roomfit" "Name=vpc-endpoint-state,Values=${1:-pending,available,pendingAcceptance}" \
    --query 'VpcEndpoints[].VpcEndpointId' --output text
}
endpoint_id() {
  local ids; ids=$(endpoint_ids "$@")
  [[ -n "$ids" ]] && echo "${ids%%[[:space:]]*}" || echo None
}

up() {
  local status; status=$(db_status)
  if [[ "$status" == "stopping" ]]; then
    # Right after aws:down: RDS can't start an instance that is still stopping.
    # (The AWS CLI has no db-instance-stopped waiter, so poll: stopping takes a few minutes.)
    echo "Database: still stopping, waiting until it has stopped..."
    for _ in $(seq 1 60); do
      status=$(db_status)
      [[ "$status" != "stopping" ]] && break
      sleep 10
    done
  fi
  if [[ "$status" == "stopped" ]]; then
    aws rds start-db-instance --db-instance-identifier "$DB" >/dev/null
    echo "Database: starting (about 5 minutes)"
  else
    echo "Database: $status"
  fi

  # Right after aws:down the old endpoint may still be deleting, and it keeps the private DNS name until it is gone:
  # a new one with private DNS would be refused.
  local deleting
  for _ in $(seq 1 30); do
    deleting=$(endpoint_id deleting)
    [[ "$deleting" == "None" ]] && break
    [[ "${waited:-}" ]] || { echo "Secrets Manager endpoint: the old one is still being deleted, waiting..."; waited=1; }
    sleep 10
  done

  local id; id=$(endpoint_id)
  if [[ "$id" != "None" ]]; then
    echo "Secrets Manager endpoint: already exists ($id)"
  else
    local subnet_a subnet_b vpc sg
    subnet_a=$(param /roomfit/private-subnet-a)
    subnet_b=$(param /roomfit/private-subnet-b)
    vpc=$(aws ec2 describe-subnets --subnet-ids "$subnet_a" --query 'Subnets[0].VpcId' --output text)
    sg=$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$vpc" "Name=group-name,Values=$ENDPOINT_SG" \
      --query 'SecurityGroups[0].GroupId' --output text)
    [[ "$sg" == "None" ]] && { echo "No security group named $ENDPOINT_SG in $vpc"; exit 1; }
    id=$(aws ec2 create-vpc-endpoint --vpc-id "$vpc" --vpc-endpoint-type Interface --service-name "$SERVICE" \
      --subnet-ids "$subnet_a" "$subnet_b" --security-group-ids "$sg" --private-dns-enabled \
      --tag-specifications "ResourceType=vpc-endpoint,Tags=[{Key=Name,Value=$ENDPOINT_NAME},{Key=project,Value=roomfit}]" \
      --query 'VpcEndpoint.VpcEndpointId' --output text)
    echo "Secrets Manager endpoint: created ($id), waiting for it to be available..."
    for _ in $(seq 1 40); do
      state=$(aws ec2 describe-vpc-endpoints --vpc-endpoint-ids "$id" --query 'VpcEndpoints[0].State' --output text)
      [[ "$(echo "$state" | tr "[:upper:]" "[:lower:]")" == "available" ]] && break
      sleep 6
    done
    echo "Secrets Manager endpoint: ${state:-unknown}"
  fi
  enable_job_trigger
  echo "Done. Wait for the database to show 'available' before using the app."
}

# The lab can switch the jobWorker's SQS trigger off between sessions. serverless deploy won't turn it
# back on (the stack already says Enabled: true), and chat and product links wait in the queue until it's on.
enable_job_trigger() {
  local uuid="" state=""
  # `|| true`: read fails on empty output (no jobWorker yet), which set -e would turn into a silent exit.
  read -r uuid state < <(aws lambda list-event-source-mappings --function-name "$JOB_WORKER" \
    --query 'EventSourceMappings[0].[UUID,State]' --output text 2>/dev/null) || true
  if [[ -z "$uuid" || "$uuid" == "None" ]]; then
    echo "Job trigger: none found for $JOB_WORKER (deploy first)"
  elif [[ "$state" == "Disabled" ]]; then
    aws lambda update-event-source-mapping --uuid "$uuid" --enabled >/dev/null
    echo "Job trigger: was off, turning it on"
  else
    echo "Job trigger: $state"
  fi
}

down() {
  local ids; ids=$(endpoint_ids)
  if [[ -n "$ids" ]]; then
    # shellcheck disable=SC2086 # one argument per endpoint ID
    aws ec2 delete-vpc-endpoints --vpc-endpoint-ids $ids >/dev/null
    echo "Secrets Manager endpoint: deleting ($ids)"
  else
    echo "Secrets Manager endpoint: none"
  fi

  local status; status=$(db_status)
  if [[ "$status" == "available" ]]; then
    aws rds stop-db-instance --db-instance-identifier "$DB" >/dev/null
    echo "Database: stopping"
  else
    echo "Database: $status (not stopped now; run again once it is 'available' if it is starting)"
  fi
  echo "Done. AWS restarts a stopped database by itself after 7 days."
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) echo "usage: $0 up|down"; exit 1 ;;
esac
