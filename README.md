# SkillHub Labs

You are tasked with designing and implementing a NEW enterprise-grade cloud platform for delivering browser-based Azure VM labs at scale.

The platform will provide secure browser access to Windows (RDP) and Linux (SSH) virtual machines using Apache Guacamole running on Azure Kubernetes Service (AKS).

The architecture must be cloud-native, scalable, secure, and optimized for enterprise environments.

=====================================================

OBJECTIVE

=====================================================

Build a new platform capable of delivering Azure VM-based labs to 500–2000 concurrent users using browser-based access.

The system must support:

• Apache Guacamole for RDP/SSH browser sessions

• Kubernetes-based container orchestration (AKS)

• Redis-based distributed session persistence

• Dynamic VM provisioning

• Multi-region failover

• Auto-scaling infrastructure

• Enterprise security standards

• Observability and cost optimization

=====================================================

GLOBAL ARCHITECTURE

=====================================================

Primary Region: East US  

Secondary Region: Central India

Each region must include:

• Azure Kubernetes Service (AKS)

• Azure Redis Cache

• Azure Database for MySQL (Guacamole backend)

• Azure VM Scale Sets or On-demand VMs

• Azure Application Gateway (WAF enabled)

• Azure Key Vault

• Azure Monitor + Log Analytics

Global components:

• Azure Front Door for global routing

• Geo-redundant DNS

• Health probe-based automatic failover

=====================================================

AKS PLATFORM DEPLOYMENT

=====================================================

Deploy Apache Guacamole as containerized services inside AKS.

Namespaces:

• guacamole

• platform-backend

• vm-orchestrator

Pods / Deployments:

• guacd service (scalable replicas)

• guacamole-web (stateless frontend)

• backend API service

• VM orchestrator service

Services:

• Internal ClusterIP for guacd

• Ingress controller for guacamole-web

Kubernetes configuration must include:

• Horizontal Pod Autoscaler

• Cluster Autoscaler

• Liveness probes

• Readiness probes

• Resource limits and requests

=====================================================

SESSION PERSISTENCE (REDIS)

=====================================================

Use Azure Cache for Redis to store distributed session data.

Redis will manage:

• Guacamole session persistence

• User session state

• Connection mappings

• Idle timeout tracking

• VM usage metrics

Requirements:

• TLS encryption

• Replication enabled

• Private endpoint access only

=====================================================

VM ORCHESTRATION MICROSERVICE

=====================================================

Develop a VM Orchestrator microservice responsible for managing Azure VM lifecycle.

Responsibilities:

• Provision Azure VMs via Azure SDK

• Support pre-provisioned VM pools

• Support on-demand VM provisioning

• Attach VMs to private subnet

• Store VM metadata in database

• Retrieve credentials from Azure Key Vault

• Assign VMs to users dynamically

• Stop VM after 20 minutes idle

• Delete expired VMs

• Update session state in Redis

Implementation must use:

• Azure SDK (Node.js or Python)

• Managed Identity authentication

• No hardcoded credentials

=====================================================

GUACAMOLE INTEGRATION SERVICE

=====================================================

Build a Guacamole integration service to manage remote connections dynamically.

Responsibilities:

• Authenticate with Guacamole REST API

• Create remote connections programmatically

• Assign connection permissions to users

• Remove connections after lab expiry

• Synchronize connection state with Redis

• Clean up sessions when lab ends

Authentication model:

• Database-backed authentication

• JWT-based SSO between platform and Guacamole

• No static Guacamole user accounts

=====================================================

FRONTEND PLATFORM FEATURES

=====================================================

Develop a web interface for lab access with the following features:

• Lab catalog and selection

• Launch Lab button

• VM status indicators:

    - Provisioning

    - Starting

    - Running

    - Idle

    - Expired

• Embedded Guacamole session (iframe)

• Session countdown timer

• Reconnect functionality

• Error and failure handling

=====================================================

MULTI-REGION DESIGN

=====================================================

Implement global routing using Azure Front Door.

Capabilities:

• Route users to nearest region

• Health probe monitoring

• Automatic failover

• Weighted traffic routing

Each region must operate independently with:

• Local VM pools

• Local Redis cache

• Local MySQL database

• Stateless backend services

Optional: metadata geo-replication.

=====================================================

AUTO-SCALING STRATEGY

=====================================================

AKS Scaling:

• Horizontal Pod Autoscaler based on CPU, memory, and session count

• Cluster node autoscaling enabled

VM Scaling:

• Maintain warm VM pools

• Scale based on:

    - Active users

    - VM request queue

    - Launch requests per minute

Predictive scaling is preferred if feasible.

=====================================================

SECURITY REQUIREMENTS

=====================================================

The platform must implement enterprise-grade security:

• No public RDP or SSH exposure

• All VMs accessible only through Guacamole

• Private network VM access

• WAF-enabled Application Gateway

• TLS encryption across services

• Azure Key Vault for secrets

• Role-based access control

• Managed identities

• Audit logging enabled

• Session timeout enforcement

• Optional disabling of clipboard/file transfer

=====================================================

OBSERVABILITY & MONITORING

=====================================================

Integrate monitoring tools:

• Azure Monitor

• Log Analytics

• Application Insights

• Prometheus (optional)

• Grafana dashboards

Track:

• Active sessions

• VM provisioning time

• Session duration

• VM idle shutdown events

• Infrastructure resource utilization

• Regional failover events

=====================================================

DATABASE SCHEMA

=====================================================

lab_vms

- id

- user_id

- lab_id

- region

- azure_vm_id

- private_ip

- status

- created_at

- expires_at

guac_connections

- id

- lab_vm_id

- guac_connection_id

- created_at

session_metrics

- id

- user_id

- vm_id

- start_time

- end_time

- idle_minutes

=====================================================

COST OPTIMIZATION

=====================================================

• Auto-stop VMs after 20 minutes idle

• Auto-delete expired VMs

• Use Spot VMs for trial environments

• Use B-series VM sizes for standard labs

• Use ephemeral disks where possible

• Scale down AKS nodes during off-peak hours

• Monitor cost per active session

=====================================================

DELIVERABLES

=====================================================

The final implementation must include:

• AKS deployment architecture

• Helm charts for Guacamole

• Backend microservices for VM orchestration

• Redis session integration

• Multi-region infrastructure setup

• Azure Front Door configuration

• Terraform Infrastructure-as-Code

• Production-ready CI/CD pipeline

• Complete architecture documentation

The system must be modular, scalable, secure, and capable of supporting enterprise-scale virtual lab environments.

This project was built with [Lovable](https://lovable.dev).

**Live app**: https://skillhub-labs.lovable.app

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/4327136a-f7af-41a1-a8d5-984c8130ef8f).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
